/* eslint-disable @typescript-eslint/no-require-imports */
const os = require('node:os');

if (process.platform === 'win32') {
  os.userInfo = () => ({
    username: process.env['USERNAME'] ?? 'node',
    uid: -1,
    gid: -1,
    shell: '',
    homedir: process.env['USERPROFILE'] ?? os.tmpdir(),
  });
}
