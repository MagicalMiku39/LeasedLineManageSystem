/**
 * What to run, as root, on the server that takes the backups: a user of its own, and this
 * system's key allowed to move files and nothing else. The values have been checked by the server
 * to hold no quotes, spaces or signs a shell would read.
 */
export function authorizeCommands(user, publicKey) {
  return [
    `id ${user} >/dev/null 2>&1 || useradd -m -s /bin/bash ${user}`,
    `H=$(getent passwd ${user} | cut -d: -f6)`,
    'mkdir -p "$H/.ssh"',
    `echo 'restrict,command="internal-sftp" ${publicKey}' >> "$H/.ssh/authorized_keys"`,
    'chmod 700 "$H/.ssh" && chmod 600 "$H/.ssh/authorized_keys"',
    `chown -R ${user}: "$H/.ssh"`
  ].join('\n');
}

const keyFiles = { 'ssh-ed25519': 'ed25519', 'ssh-rsa': 'rsa' };

/** Shows the other server's own fingerprint, to hold against the one read over the network. */
export function fingerprintCommand(type) {
  return `ssh-keygen -lf /etc/ssh/ssh_host_${keyFiles[type] || 'ecdsa'}_key.pub`;
}
