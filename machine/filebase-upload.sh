#!/bin/sh
# Upload a CAR to Filebase in parts (S3 multipart), each part retried on its own; Filebase imports the whole
# as one IPFS folder and pins it. Prints the CID Filebase reports. Keys come from $HOME/.filebase.env and are
# never printed; BUCKET overrides the file's bucket.
#   BUCKET=<bucket> sh machine/filebase-upload.sh <file.car> <object name>
set -eu
car="$1"; name="$2"
env_file="$HOME/.filebase.env"
key=$(sed -n 's/^FILEBASE_KEY=//p' "$env_file" | tr -d '\r')
secret=$(sed -n 's/^FILEBASE_SECRET=//p' "$env_file" | tr -d '\r')
bucket=${BUCKET:-$(sed -n 's/^FILEBASE_BUCKET=//p' "$env_file" | tr -d '\r')}
url="https://s3.filebase.io/$bucket/$name"
s3() { printf 'user = "%s:%s"\n' "$key" "$secret" | curl --silent --show-error --config - --aws-sigv4 "aws:amz:us-east-1:s3" -H "x-amz-content-sha256: UNSIGNED-PAYLOAD" "$@"; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Uploads of this name left unfinished by an earlier run (a lost connection, a sleeping computer) are
# aborted first, so their parts are not kept.
for stale in $(s3 --max-time 60 "https://s3.filebase.io/$bucket?uploads&prefix=$name" | grep -o '<UploadId>[^<]*</UploadId>' | sed 's:</*UploadId>::g'); do
  s3 --max-time 60 -X DELETE -o /dev/null "$url?uploadId=$stale" || true
  echo "aborted an unfinished earlier upload"
done
split -b 64m -d -a 3 "$car" "$work/part."
upload_id=$(s3 -X POST -H "x-amz-meta-import: car" "$url?uploads" | sed -n 's:.*<UploadId>\(.*\)</UploadId>.*:\1:p')
[ -n "$upload_id" ] || { echo "Filebase did not start the upload"; exit 1; }
echo "upload id received; $(ls "$work"/part.* | wc -l) parts"
n=0
for p in "$work"/part.*; do
  n=$((n + 1))
  done_=""
  # Each part up to five times, 15 minutes each, until Filebase answers 200 to it.
  for try in 1 2 3 4 5; do
    code=$(s3 --max-time 900 -X PUT --upload-file "$p" -o /dev/null -w '%{http_code}' "$url?partNumber=$n&uploadId=$upload_id" || true)
    [ "$code" = "200" ] && { done_=1; break; }
    echo "part $n: try $try failed ($code)"; sleep 5
  done
  [ -n "$done_" ] || { echo "part $n failed five times"; s3 -X DELETE "$url?uploadId=$upload_id" >/dev/null || true; exit 1; }
  echo "part $n done"
done
# The parts as Filebase holds them (ListParts), not as this script saw them: a part retried after a lost
# answer is named by what Filebase kept.
s3 --max-time 120 "$url?uploadId=$upload_id&max-parts=1000" | tr -d '\r\n' | grep -o '<Part>.*</Part>' | sed 's:</Part>:</Part>\n:g' \
  | sed -n 's:.*<PartNumber>\([0-9]*\)</PartNumber>.*<ETag>\([^<]*\)</ETag>.*:<Part><PartNumber>\1</PartNumber><ETag>\2</ETag></Part>:p' > "$work/parts.xml"
held=$(grep -c '<Part>' "$work/parts.xml" || true)
[ "$held" = "$n" ] || { echo "Filebase holds $held of $n parts"; exit 1; }
{ printf '<CompleteMultipartUpload>'; tr -d '\n' < "$work/parts.xml"; printf '</CompleteMultipartUpload>'; } > "$work/complete.xml"
s3 -X POST -H "Content-Type: application/xml" --data-binary "@$work/complete.xml" "$url?uploadId=$upload_id" | grep -o '<ETag>[^<]*</ETag>\|<Code>[^<]*</Code>' || true
s3 --head "$url" | tr -d '\r' | grep -i '^x-amz-meta-cid:' || echo "no CID reported yet"
