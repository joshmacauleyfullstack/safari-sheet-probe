#!/usr/bin/env bash
# Can this runner load the booking frames at all? curl each origin, then open each page
# in plain Safari (no automation) and screenshot it, with WebKit's log alongside.
set -uo pipefail
mkdir -p "$OUT"
UA='Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1'
FAIL=0

echo "== runner public IP: $(curl -s --max-time 10 https://api.ipify.org || echo unknown)" | tee "$OUT/curl.txt"
for url in \
  'https://sbtravel.nuitee.link/?language=en&currency=ZAR' \
  'https://hotels.travelstart.co.za/' \
  'https://www.travelstart.co.za/accommodation'; do
  echo "== $url" | tee -a "$OUT/curl.txt"
  code=$(curl -sS -L --max-time 30 -A "$UA" -H 'Sec-Fetch-Dest: iframe' -H 'Referer: http://localhost:8080/' \
    -D "$OUT/headers.tmp" -o "$OUT/body.tmp" -w '%{http_code} %{size_download}B %{time_total}s' "$url" 2>&1)
  echo "result: $code" | tee -a "$OUT/curl.txt"
  grep -iE '^(HTTP/|server|x-cache|x-amz-cf-pop|cf-ray|cf-mitigated|content-security-policy|x-frame-options|location)' "$OUT/headers.tmp" | tee -a "$OUT/curl.txt"
  echo "title: $(grep -o '<title>[^<]*</title>' "$OUT/body.tmp" | head -1)" | tee -a "$OUT/curl.txt"
  case "$code" in 200*) ;; *) FAIL=1 ;; esac
done
rm -f "$OUT/headers.tmp" "$OUT/body.tmp"

(cd site && python3 -m http.server 8080 > "$OUT/http.log" 2>&1 &)
sleep 2

LOGPID=
xcrun simctl spawn "$UDID" log stream --style compact --level info \
  --predicate 'subsystem BEGINSWITH "com.apple.WebKit" OR process == "MobileSafari"' > "$OUT/webkit.log" 2>&1 &
LOGPID=$!

i=0
for url in \
  'https://sbtravel.nuitee.link/?language=en&currency=ZAR' \
  'https://hotels.travelstart.co.za/' \
  'http://localhost:8080/sbsa.html' \
  'http://localhost:8080/b2c-nofix.html'; do
  i=$((i + 1))
  echo "== Safari: $url"
  xcrun simctl openurl "$UDID" "$url"
  sleep 20
  xcrun simctl io "$UDID" screenshot --type=png "$OUT/$i-20s.png"
  sleep 25
  xcrun simctl io "$UDID" screenshot --type=png "$OUT/$i-45s.png"
done
echo "$i pages captured"
kill "$LOGPID" 2>/dev/null || true
grep -iE 'error|fail|blocked|denied|refused|403|frame' "$OUT/webkit.log" | grep -viE 'NSURLErrorDomain Code=-999' | tail -200 > "$OUT/webkit-errors.log" || true
echo "webkit log lines: $(wc -l < "$OUT/webkit.log"), filtered: $(wc -l < "$OUT/webkit-errors.log")"
exit $FAIL
