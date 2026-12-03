// electron-builder hook: without a Developer ID the macOS app keeps only Electron's linker
// signature, which no longer matches the bundle ("code has no resources…") and makes macOS
// refuse to open it. Re-sign the whole bundle ad hoc so the signature is valid.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

exports.default = async function adhocSign(ctx) {
  if (ctx.electronPlatformName !== 'darwin') return;
  const appPath = path.join(ctx.appOutDir, `${ctx.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appPath], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'inherit' });
};
