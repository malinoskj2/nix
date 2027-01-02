#!/usr/bin/env bash
@check@ -- "$@" || exit 1
exec @gh@ "$@"
