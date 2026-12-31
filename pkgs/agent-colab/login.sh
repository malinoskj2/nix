# shellcheck shell=bash
target=$1
umask 027
draft=$(mktemp -p "$(dirname -- "$target")" .login.XXXXXXXX)
trap 'rm -f -- "$draft"' EXIT

status=0
read_login "$draft" 2>/dev/null || status=$?
case $status in
  0)
    chmod 640 -- "$draft"
    mv --no-copy -fT -- "$draft" "$target"
    ;;
  3)
    # Only a successful search of the unlocked keyring means that Jesse signed out.
    rm -f -- "$target"
    ;;
  *)
    echo "agent-colab: the keyring is locked or has no usable Colab login, keeping the last one" >&2
    ;;
esac
