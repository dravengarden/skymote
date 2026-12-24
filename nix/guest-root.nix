# The read-only disk of every sandbox: our program and the tools commands can use. Nothing of the host is in it.
{ lib, stdenv, runCommand, erofs-utils, closureInfo, buildEnv, writeTextDir, guest, tools }:
let
  env = buildEnv { name = "sandbox-tools"; paths = tools; pathsToLink = [ "/bin" "/lib" "/include" "/share" "/etc" ]; ignoreCollisions = true; };
  closure = closureInfo { rootPaths = [ env guest ]; };
in runCommand "skymote-guest-root.erofs" { nativeBuildInputs = [ erofs-utils ]; } ''
  mkdir -p root/{nix/store,proc,sys,dev,work,tmp,disk,etc,usr,run,var/tmp}
  xargs -a ${closure}/store-paths cp -a -t root/nix/store
  # npm asks for as many packages at once as there are processors, minus one. With two processors that is one after the
  # other, although it only waits for the network. The limit for running install scripts stays as it is.
  tree=$(find root/nix/store -type f -path '*/npm/node_modules/@npmcli/arborist/lib/arborist/build-ideal-tree.js'); chmod u+w $(dirname $tree)
  sed -i -E 's/await promiseCallLimit\((queue|promises)\)$/await promiseCallLimit(\1, { limit: 12 })/' $tree
  [ $(grep -c 'limit: 12' $tree) = 2 ]
  ln -s ${env}/bin root/bin; ln -s ${env}/bin root/usr/bin; ln -s ${env}/lib root/lib; ln -s ${env}/include root/usr/include
  cp ${guest}/bin/skymote-guest root/init
  printf '127.0.0.1 localhost\n::1 localhost\n127.0.0.1 sandbox\n127.0.0.2 npm.sandbox\n127.0.0.3 git.sandbox\n' > root/etc/hosts
  printf 'root:x:0:0:root:/:/bin/sh\nagent:x:1000:100:agent:/work:/bin/bash\n' > root/etc/passwd
  printf 'root:x:0:\nusers:x:100:\n' > root/etc/group
  printf 'hosts: files\npasswd: files\ngroup: files\n' > root/etc/nsswitch.conf
  mkfs.erofs -zlz4 -T0 --all-root $out root
''
