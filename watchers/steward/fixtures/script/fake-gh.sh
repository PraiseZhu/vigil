#!/bin/sh
case "$1:$2" in
  api:--hostname)
    test "$3:$4" = github.com:user || exit 64
    test -n "$FIXTURE_GH_LOGIN" || exit 1
    printf '%s\n' "$FIXTURE_GH_LOGIN"
    ;;
  api:repos/example-org/example-repo/pulls\?state=open\&per_page=100)
    printf '[[]]\n'
    ;;
  api:repos/unavailable-org/example-repo/pulls\?state=open\&per_page=100)
    printf 'gh: forbidden (HTTP 403)\n' >&2
    exit 1
    ;;
  api:graphql)
    test "${STEWARD_FIXTURE_PULL_MERGED:-}" = 1 || exit 64
    printf '{"data":{"repository":{"pullRequest":{"number":7,"state":"MERGED","headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}}}\n'
    ;;
  *) exit 64 ;;
esac
