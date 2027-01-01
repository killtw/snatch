#!/bin/sh
set -eu

# Pin Docker's default allowlist and add the calls used by unshare and Chromium.
revision=8c7b0d245fcc96dcb12ded02e1c2a976933cda90
base=$(mktemp)
trap 'rm -f "$base"' EXIT
curl --fail --silent --show-error --location --max-time 30 \
  "https://raw.githubusercontent.com/moby/profiles/$revision/seccomp/default.json" -o "$base"
printf '%s  %s\n' 3320527d4568265ac97a077609b1bfd4cfd0d789eeb9239b7e094b1526675406 "$base" | sha256sum -c - >&2

# clone uses argument 0 for flags on amd64 and arm64. Preserve clone3's ENOSYS fallback.
# unshare: NEWUSER alone or NEWUSER|NEWNET|NEWPID|NEWNS. clone: NEWUSER, NEWPID,
# or NEWUSER|NEWPID|NEWNET, with SIGCHLD. mount: MS_REC|MS_PRIVATE or nosuid,nodev,noexec.
jq '
  def allow($name; $index; $value): {
    names: [$name], action: "SCMP_ACT_ALLOW", args: [{index: $index, op: "SCMP_CMP_EQ", value: $value}]
  };
  .syscalls += [
    allow("unshare"; 0; 268435456),
    allow("unshare"; 0; 1879179264),
    allow("clone"; 0; 268435473),
    allow("clone"; 0; 536870929),
    allow("clone"; 0; 1879048209),
    allow("mount"; 3; 278528),
    allow("mount"; 3; 14),
    {names: ["chroot"], action: "SCMP_ACT_ALLOW"}
  ]
' "$base"
