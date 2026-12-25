const version = process.versions.node;
const major = Number(version.split('.')[0]);
if (major < 22) {
  console.error(`Node.js 22+ necessário. Versão atual: ${version}.`);
  process.exitCode = 1;
} else {
  console.log(`Node.js runtime confirmado: v${version}.`);
}
