# shellcheck shell=bash
umask 077
die() {
  echo "gdrive-signin: $*" >&2
  exit 1
}
in_file() {
  secret list | grep -E "^$1 +host +yes " >/dev/null
}
for name in gdrive-client-id gdrive-client-secret; do
  in_file "$name" || die "$name isn't in the secret store yet; run 'secret add $name' first"
done
client_id=$(secret show gdrive-client-id) || die "couldn't read gdrive-client-id"
client_secret=$(secret show gdrive-client-secret) || die "couldn't read gdrive-client-secret"
[[ -n $client_id && -n $client_secret ]] || die "the client ID or secret is empty"

echo "Approve rclone in the browser window that opens. Nothing is saved until you do." >&2
out=$(RCLONE_DRIVE_CLIENT_ID=$client_id RCLONE_DRIVE_CLIENT_SECRET=$client_secret RCLONE_DRIVE_SCOPE=drive \
  rclone authorize drive --config /dev/null) || die "sign-in didn't finish; nothing was saved"
unset client_secret
token=$(printf '%s\n' "$out" | sed -n '/^Paste the following/{n;p;q}')
unset out
printf '%s' "$token" | jq -e '.refresh_token | type == "string" and length > 0' >/dev/null ||
  die "Google returned no refresh token; nothing was saved"

if in_file gdrive-token; then
  printf '%s' "$token" | secret rotate gdrive-token
else
  printf '%s' "$token" | secret add gdrive-token
fi
unset token
secret apply
