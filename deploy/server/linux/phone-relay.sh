#!/data/data/com.termux/files/usr/bin/bash
set -eu
umask 077
export PATH=/data/data/com.termux/files/usr/bin:$PATH
dir="$HOME/rightdata-mobile/phone-relay"
cd "$dir"
if [ "${1:-}" != supervise ]; then
  nohup setsid "$0" supervise </dev/null >/dev/null 2>&1 &
  exit 0
fi
exec 9>supervisor.lock
flock -n 9 || exit 0
echo $$ >supervisor.pid
while :; do
  proot-distro login --bind "$dir:/mnt/phone-relay" rightdata-debian -- /mnt/phone-relay/agent /mnt/phone-relay/identity 2>&1 |
    while IFS= read -r line; do
      if [ -f agent.log ] && [ "$(wc -c <agent.log)" -gt 262144 ]; then mv -f agent.log agent.log.1; fi
      printf '%s\n' "$line" >>agent.log
    done
  sleep 5
done
