#!/usr/bin/env bash
# chutchut's phone door on AWS, beside Amazon Connect in us-east-1: one bucket for the flow's recordings, the gate the flow
# asks before it records, and the function that transcribes a recording, files the call in chutchut's home region
# (eu-west-1, the mail door's table) and tells tafs cloud. Idempotent: a rerun brings each piece back to what this file
# says. It never prints an account id or an ARN, and it removes nothing.
#
#   deploy/call.sh up         create or update everything above
#   deploy/call.sh check      run every check `up` runs before it calls AWS, and stop there
#   deploy/call.sh policies   print the policies it would set, as JSON, without calling AWS (for review and tests)
#
# Environment:
#   CHUTCHUT_CALL_BUCKET           the recordings bucket's name (required: bucket names are global)
#   CHUTCHUT_CONNECT_INSTANCE      the Connect instance's ARN, in AWS_REGION; its claimed numbers are the doors
#   CHUTCHUT_TAFS_CALL_WEBHOOK     tafs cloud's call webhook (https://…/v1/doors/call)
#   CHUTCHUT_WEBHOOK_SECRET_PARAM  the SSM SecureString in CHUTCHUT_HOME_REGION holding the webhook's signing secret,
#                                  put there by its owner, never by this script or in this repository
#   CHUTCHUT_CALLER_KEY_PARAM      the SSM SecureString in CHUTCHUT_HOME_REGION holding the key callers are counted with
#                                  (a keyed hash: a plain hash of a phone number is worked back in hours), put there by
#                                  its owner too
#   CHUTCHUT_NAME                  the prefix for the functions, roles and Transcribe jobs (default chutchut)
#   CHUTCHUT_TABLE                 the table calls are filed and counted in (default <name>-mail, deploy/aws.sh's)
#   CHUTCHUT_HOME_REGION           where that table and the secret are (default eu-west-1)
#   CHUTCHUT_CALLS_PER_DOOR, CHUTCHUT_CALLS_PER_CALLER, CHUTCHUT_CALLS_PER_DAY   the day's limits (default 20, 3, 100)
#   AWS_REGION                     default us-east-1, where the instance is
#
# The bucket: Block Public Access on every setting, a policy that refuses any request not over TLS, encrypted at rest
# (SSE-S3), and everything in it deleted after a day: the function deletes each recording once transcribed, and this is
# the backstop. Connect writes the flow's recordings under calls/ (the instance's CALL_RECORDINGS storage), and each
# new .wav there starts the call function.
#
# The functions (built by `npm run build`, Node 22 on arm64, logs kept 30 days), each with a role that may do only what
# it does:
#   - the gate, which the instance's flow invokes before recording: counts the call in the table, reads which numbers
#     are doors, and a door's own greeting and live words (only `greeting#` and `live#` items: never a filed call); at
#     most a few seconds;
#   - the call function: reads the contact, has the recording transcribed (Transcribe writes under transcripts/), files
#     the call, reads the webhook's secret, and deletes the recording and its transcript; up to 10 minutes, since
#     transcribing waits up to 5.
#
# The flow itself (the greeting, the gate, the recording of at most 3 minutes, the busy line) is the instance's, made in
# Connect; this script doesn't publish it. With an open line the gate may hand it a door's own greeting
# (`$.External.greeting`, and `$.External.language` for its Set voice), and with a busy one the door's own busy line
# (`$.External.busy`): the flow says those, else its own. The instance must record to nothing else: every recording it makes lands in
# this bucket, is deleted within a day, and a recording of a call to a door is filed. So `up` refuses an instance that
# already records to another bucket.
set -euo pipefail

MODE=${1:-}
REGION=${AWS_REGION:-us-east-1}
HOME_REGION=${CHUTCHUT_HOME_REGION:-eu-west-1}
NAME=${CHUTCHUT_NAME:-chutchut}
BUCKET=${CHUTCHUT_CALL_BUCKET:-}
INSTANCE=${CHUTCHUT_CONNECT_INSTANCE:-}
TABLE=${CHUTCHUT_TABLE:-$NAME-mail}
SECRET_PARAM=${CHUTCHUT_WEBHOOK_SECRET_PARAM:-}
CALLER_KEY_PARAM=${CHUTCHUT_CALLER_KEY_PARAM:-}
PREFIX=calls/
TRANSCRIPTS=transcripts/

fail() { echo "$1" >&2; exit 2; }
[[ "$NAME" =~ ^[A-Za-z0-9_-]{1,40}$ ]] || fail "CHUTCHUT_NAME isn't a name"
[[ "$BUCKET" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || fail "CHUTCHUT_CALL_BUCKET names the recordings bucket"
[[ "$INSTANCE" =~ ^arn:aws:connect:([a-z0-9-]+):[0-9]{12}:instance/[0-9a-f-]{36}$ ]] || fail "CHUTCHUT_CONNECT_INSTANCE isn't a Connect instance's ARN"
[[ "${BASH_REMATCH[1]}" == "$REGION" ]] || fail "the Connect instance isn't in $REGION"
INSTANCE_ID=${INSTANCE##*/}
[[ "$SECRET_PARAM" =~ ^/[A-Za-z0-9_./-]+$ ]] || fail "CHUTCHUT_WEBHOOK_SECRET_PARAM isn't an SSM parameter name"
[[ "$CALLER_KEY_PARAM" =~ ^/[A-Za-z0-9_./-]+$ ]] || fail "CHUTCHUT_CALLER_KEY_PARAM isn't an SSM parameter name"
[[ "$TABLE" =~ ^[A-Za-z0-9_.-]{3,255}$ ]] || fail "CHUTCHUT_TABLE isn't a table name"
[[ "$HOME_REGION" =~ ^[a-z]{2}(-[a-z]+)+-[0-9]$ ]] || fail "CHUTCHUT_HOME_REGION isn't a region"
for v in CHUTCHUT_CALLS_PER_DOOR CHUTCHUT_CALLS_PER_CALLER CHUTCHUT_CALLS_PER_DAY; do
  [[ -z "${!v:-}" || "${!v}" =~ ^[0-9]{1,6}$ ]] || fail "$v is a whole number"
done

aws() ( command aws --region "$REGION" --output text "$@" )
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIST=${CHUTCHUT_DIST:-$ROOT/dist}

bucket_policy() {
  cat <<JSON
{"Version":"2012-10-17","Statement":[
 {"Sid":"TlsOnly","Effect":"Deny","Principal":"*","Action":"s3:*","Resource":["arn:aws:s3:::$BUCKET","arn:aws:s3:::$BUCKET/*"],
  "Condition":{"Bool":{"aws:SecureTransport":"false"}}}
]}
JSON
}

lifecycle() {
  cat <<JSON
{"Rules":[{"ID":"calls-1-day","Status":"Enabled","Filter":{"Prefix":""},"Expiration":{"Days":1}}]}
JSON
}

lambda_trust() {
  cat <<JSON
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}
JSON
}

# Each function's role: only what it does, on only its own resources. Listing the instance's numbers can't be scoped
# to a resource in IAM, so it's the one "*", and only for that action.
function_policy() { # account function
  local table="arn:aws:dynamodb:$HOME_REGION:$1:table/$TABLE" own
  local numbers='{"Sid":"Doors","Effect":"Allow","Action":"connect:ListPhoneNumbersV2","Resource":"*"}'
  case "$2" in
    gate) own="{\"Sid\":\"Count\",\"Effect\":\"Allow\",\"Action\":\"dynamodb:UpdateItem\",\"Resource\":\"$table\"},
 {\"Sid\":\"Greeting\",\"Effect\":\"Allow\",\"Action\":\"dynamodb:GetItem\",\"Resource\":\"$table\",
  \"Condition\":{\"ForAllValues:StringLike\":{\"dynamodb:LeadingKeys\":[\"greeting#*\",\"live#*\"]}}},
 $numbers,
 {\"Sid\":\"CallerKey\",\"Effect\":\"Allow\",\"Action\":\"ssm:GetParameter\",\"Resource\":\"arn:aws:ssm:$HOME_REGION:$1:parameter$CALLER_KEY_PARAM\"}" ;;
    call) own="{\"Sid\":\"File\",\"Effect\":\"Allow\",\"Action\":[\"dynamodb:GetItem\",\"dynamodb:PutItem\",\"dynamodb:UpdateItem\"],\"Resource\":\"$table\"},
 $numbers,
 {\"Sid\":\"Contact\",\"Effect\":\"Allow\",\"Action\":\"connect:DescribeContact\",\"Resource\":\"$INSTANCE/contact/*\"},
 {\"Sid\":\"Recordings\",\"Effect\":\"Allow\",\"Action\":[\"s3:GetObject\",\"s3:DeleteObject\"],\"Resource\":[\"arn:aws:s3:::$BUCKET/$PREFIX*\",\"arn:aws:s3:::$BUCKET/$TRANSCRIPTS*\"]},
 {\"Sid\":\"TranscriptOut\",\"Effect\":\"Allow\",\"Action\":\"s3:PutObject\",\"Resource\":\"arn:aws:s3:::$BUCKET/$TRANSCRIPTS*\"},
 {\"Sid\":\"Transcribe\",\"Effect\":\"Allow\",\"Action\":[\"transcribe:StartTranscriptionJob\",\"transcribe:GetTranscriptionJob\",\"transcribe:DeleteTranscriptionJob\"],
  \"Resource\":\"arn:aws:transcribe:$REGION:$1:transcription-job/$NAME-call-*\"},
 {\"Sid\":\"WebhookSecret\",\"Effect\":\"Allow\",\"Action\":\"ssm:GetParameter\",\"Resource\":\"arn:aws:ssm:$HOME_REGION:$1:parameter$SECRET_PARAM\"}" ;;
  esac
  printf '%s' "{\"Version\":\"2012-10-17\",\"Statement\":[$own,
 {\"Sid\":\"Logs\",\"Effect\":\"Allow\",\"Action\":[\"logs:CreateLogStream\",\"logs:PutLogEvents\"],\"Resource\":\"arn:aws:logs:$REGION:$1:log-group:/aws/lambda/$NAME-$2:*\"}]}"
}

# Each new .wav under calls/ starts the call function.
notification() { # account
  cat <<JSON
{"LambdaFunctionConfigurations":[{"Id":"$NAME-call","LambdaFunctionArn":"arn:aws:lambda:$REGION:$1:function:$NAME-call","Events":["s3:ObjectCreated:*"],
 "Filter":{"Key":{"FilterRules":[{"Name":"prefix","Value":"$PREFIX"},{"Name":"suffix","Value":".wav"}]}}}]}
JSON
}

# Where Connect writes the flow's recordings: calls/ in this bucket (Connect adds the date and the contact's file name).
storage() {
  printf '%s' "{\"StorageType\":\"S3\",\"S3Config\":{\"BucketName\":\"$BUCKET\",\"BucketPrefix\":\"${PREFIX%/}\"}}"
}

# The functions' settings. Every value is checked above, so none can carry a quote into this JSON.
environment() { # tafs-webhook
  local env="{\"Variables\":{\"CHUTCHUT_NAME\":\"$NAME\",\"CHUTCHUT_TABLE\":\"$TABLE\",\"CHUTCHUT_HOME_REGION\":\"$HOME_REGION\",\"CHUTCHUT_CALL_BUCKET\":\"$BUCKET\",\"CHUTCHUT_CALL_PREFIX\":\"$PREFIX\",\"CHUTCHUT_CONNECT_INSTANCE\":\"$INSTANCE\",\"CHUTCHUT_TAFS_CALL_WEBHOOK\":\"$1\",\"CHUTCHUT_WEBHOOK_SECRET_PARAM\":\"$SECRET_PARAM\",\"CHUTCHUT_CALLER_KEY_PARAM\":\"$CALLER_KEY_PARAM\""
  local v
  for v in CHUTCHUT_CALLS_PER_DOOR CHUTCHUT_CALLS_PER_CALLER CHUTCHUT_CALLS_PER_DAY; do
    [[ -n "${!v:-}" ]] && env+=",\"$v\":\"${!v}\""
  done
  printf '%s' "$env}}"
}

if [[ "$MODE" == policies ]]; then
  # A made-up account, so the shapes can be read and tested with no AWS access.
  a=000000000000
  printf '%s\n' "{\"bucket\":$(bucket_policy),\"lifecycle\":$(lifecycle),\"lambda_trust\":$(lambda_trust),\"gate\":$(function_policy $a gate),\"call\":$(function_policy $a call),\"notification\":$(notification $a),\"storage\":$(storage),\"environment\":$(environment https://tafs.example.test/v1/doors/call)}"
  exit 0
fi
[[ "$MODE" == up || "$MODE" == check ]] || fail "usage: deploy/call.sh up | check | policies"
TAFS_WEBHOOK=${CHUTCHUT_TAFS_CALL_WEBHOOK:-}
[[ "$TAFS_WEBHOOK" =~ ^https://[a-z0-9.-]+(:[0-9]+)?/v1/doors/call$ ]] || fail "CHUTCHUT_TAFS_CALL_WEBHOOK isn't tafs cloud's call webhook"
[[ "$MODE" == check ]] && exit 0
[[ -f "$DIST/gate.mjs" && -f "$DIST/call.mjs" ]] || fail "build the functions first: npm run build"
# `up` deploys dist/ as it is, so it must be built from the checked-out commit (npm run build writes it to dist/BUILD).
BUILT=$(cat "$DIST/BUILD" 2>/dev/null || true)
CHECKOUT=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)
[[ -n "$CHECKOUT" && "$BUILT" == "$CHECKOUT" ]] || fail "dist/ was built from ${BUILT:-an unknown commit}, not the checkout ($CHECKOUT): npm run build"
# A failure inside $(…) stops the run too (bash 4.4 or later).
if ! shopt -s inherit_errexit 2>/dev/null; then fail "deploy/call.sh needs bash 4.4 or later"; fi
ACCOUNT=$(aws sts get-caller-identity --query Account)

bucket() {
  if ! aws s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1; then
    if [[ "$REGION" == us-east-1 ]]; then
      aws s3api create-bucket --bucket "$BUCKET" >/dev/null
    else
      aws s3api create-bucket --bucket "$BUCKET" --create-bucket-configuration "LocationConstraint=$REGION" >/dev/null
    fi
  fi
  aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration \
    BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
  aws s3api put-bucket-ownership-controls --bucket "$BUCKET" --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'
  aws s3api put-bucket-encryption --bucket "$BUCKET" --server-side-encryption-configuration \
    '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
  aws s3api put-bucket-lifecycle-configuration --bucket "$BUCKET" --lifecycle-configuration "$(lifecycle)"
  aws s3api put-bucket-policy --bucket "$BUCKET" --policy "$(bucket_policy)"
}

# One function: its role and policy, its code (dist/<name>.mjs as index.mjs), its settings, and its logs kept 30 days.
function_up() { # name timeout
  local fn=$NAME-$1 role=$NAME-$1
  if ! aws iam get-role --role-name "$role" --query Role.RoleName >/dev/null 2>&1; then
    aws iam create-role --role-name "$role" --assume-role-policy-document "$(lambda_trust)" --query Role.RoleName >/dev/null
    sleep 10 # IAM is eventually consistent
  fi
  aws iam put-role-policy --role-name "$role" --policy-name "$1" --policy-document "$(function_policy "$ACCOUNT" "$1")"
  local role_arn; role_arn=$(aws iam get-role --role-name "$role" --query Role.Arn)
  local dir; dir=$(mktemp -d)
  cp "$DIST/$1.mjs" "$dir/index.mjs"
  (cd "$dir" && zip -q function.zip index.mjs)
  local env; env=$(environment "$TAFS_WEBHOOK")
  if aws lambda get-function --function-name "$fn" --query Configuration.FunctionName >/dev/null 2>&1; then
    aws lambda update-function-code --function-name "$fn" --zip-file "fileb://$dir/function.zip" --query FunctionName >/dev/null
    aws lambda wait function-updated-v2 --function-name "$fn"
  else
    local i
    for i in 1 2 3 4 5; do # a new role takes a moment to be assumable
      if aws lambda create-function --function-name "$fn" --runtime nodejs22.x --architectures arm64 --handler index.handler \
        --role "$role_arn" --zip-file "fileb://$dir/function.zip" --timeout "$2" --memory-size 256 --query FunctionName >/dev/null 2>&1; then break; fi
      [[ $i == 5 ]] && { echo "couldn't create $fn" >&2; exit 1; }
      sleep 5
    done
    aws lambda wait function-active-v2 --function-name "$fn"
  fi
  aws lambda update-function-configuration --function-name "$fn" --timeout "$2" --environment "$env" --query FunctionName >/dev/null
  aws lambda wait function-updated-v2 --function-name "$fn"
  if [[ -z "$(aws logs describe-log-groups --log-group-name-prefix "/aws/lambda/$fn" --query "logGroups[?logGroupName=='/aws/lambda/$fn'].logGroupName")" ]]; then
    aws logs create-log-group --log-group-name "/aws/lambda/$fn"
  fi
  aws logs put-retention-policy --log-group-name "/aws/lambda/$fn" --retention-in-days 30
  rm -rf "$dir"
}

# The bucket may start the call function, for this bucket in this account only; then the event is set.
trigger() {
  local fn=$NAME-call
  if ! aws lambda get-policy --function-name "$fn" --query Policy 2>/dev/null | grep -q '"Sid":"recordings"'; then
    aws lambda add-permission --function-name "$fn" --statement-id recordings --action lambda:InvokeFunction \
      --principal s3.amazonaws.com --source-arn "arn:aws:s3:::$BUCKET" --source-account "$ACCOUNT" >/dev/null
  fi
  aws s3api put-bucket-notification-configuration --bucket "$BUCKET" --notification-configuration "$(notification "$ACCOUNT")"
}

# The instance writes the flow's recordings to the bucket, and its flows may invoke the gate.
instance() {
  local existing; existing=$(aws connect list-instance-storage-configs --instance-id "$INSTANCE_ID" --resource-type CALL_RECORDINGS \
    --query 'StorageConfigs[0].AssociationId')
  if [[ -n "$existing" && "$existing" != None ]]; then
    local where; where=$(aws connect describe-instance-storage-config --instance-id "$INSTANCE_ID" --resource-type CALL_RECORDINGS \
      --association-id "$existing" --query 'StorageConfig.S3Config.BucketName')
    if [[ "$where" != "$BUCKET" ]]; then
      echo "the instance already records calls to another bucket: its recordings would move here, be deleted in a day, and be filed. Not changed." >&2
      exit 3
    fi
  fi
  if [[ -z "$existing" || "$existing" == None ]]; then
    aws connect associate-instance-storage-config --instance-id "$INSTANCE_ID" --resource-type CALL_RECORDINGS --storage-config "$(storage)" >/dev/null
  else
    aws connect update-instance-storage-config --instance-id "$INSTANCE_ID" --resource-type CALL_RECORDINGS --association-id "$existing" --storage-config "$(storage)"
  fi
  local gate_arn; gate_arn=$(aws lambda get-function --function-name "$NAME-gate" --query Configuration.FunctionArn)
  if ! aws connect list-lambda-functions --instance-id "$INSTANCE_ID" --query 'LambdaFunctions' | tr '\t' '\n' | grep -qx "$gate_arn"; then
    aws connect associate-lambda-function --instance-id "$INSTANCE_ID" --function-arn "$gate_arn"
  fi
}

bucket
function_up gate 8
function_up call 600
# A flood of calls can't run up the table or the account's Lambda room.
aws lambda put-function-concurrency --function-name "$NAME-gate" --reserved-concurrent-executions 10 >/dev/null
aws lambda put-function-concurrency --function-name "$NAME-call" --reserved-concurrent-executions 5 >/dev/null
trigger
instance
echo "chutchut phone door: bucket $BUCKET (recordings under $PREFIX, a day at most), functions $NAME-gate and $NAME-call in $REGION, filing in $TABLE ($HOME_REGION)"
