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
split -b 64m -d -a 3 "$car" "$work/part."
upload_id=$(s3 -X POST -H "x-amz-meta-import: car" "$url?uploads" | sed -n 's:.*<UploadId>\(.*\)</UploadId>.*:\1:p')
[ -n "$upload_id" ] || { echo "Filebase did not start the upload"; exit 1; }
echo "upload id received; $(ls "$work"/part.* | wc -l) parts"
n=0
parts=""
for p in "$work"/part.*; do
  n=$((n + 1))
  etag=""
  for try in 1 2 3 4 5; do
    etag=$(s3 -X PUT --upload-file "$p" -D - -o /dev/null "$url?partNumber=$n&uploadId=$upload_id" | tr -d '\r' | sed -n 's/^[Ee][Tt]ag: *//p')
    [ -n "$etag" ] && break
    echo "part $n: try $try failed"; sleep 5
  done
  [ -n "$etag" ] || { echo "part $n failed five times"; s3 -X DELETE "$url?uploadId=$upload_id" >/dev/null || true; exit 1; }
  parts="$parts<Part><PartNumber>$n</PartNumber><ETag>$etag</ETag></Part>"
  echo "part $n done"
done
printf '<CompleteMultipartUpload>%s</CompleteMultipartUpload>' "$parts" > "$work/complete.xml"
s3 -X POST -H "Content-Type: application/xml" --data-binary "@$work/complete.xml" "$url?uploadId=$upload_id" | grep -o '<ETag>[^<]*</ETag>\|<Code>[^<]*</Code>' || true
s3 --head "$url" | tr -d '\r' | grep -i '^x-amz-meta-cid:' || echo "no CID reported yet"
