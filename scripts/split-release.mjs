import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

function splitFile(srcPath, outDir, baseName, chunkSize = 60 * 1024 * 1024) {
  if (!fs.existsSync(srcPath)) {
    console.error(`Source file not found: ${srcPath}`);
    return null;
  }
  fs.mkdirSync(outDir, { recursive: true });
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(srcPath, 'r');
  const stat = fs.fstatSync(fd);
  const totalSize = stat.size;

  let offset = 0;
  let partIndex = 1;
  const parts = [];

  const buffer = Buffer.alloc(chunkSize);
  while (offset < totalSize) {
    const toRead = Math.min(chunkSize, totalSize - offset);
    const bytesRead = fs.readSync(fd, buffer, 0, toRead, offset);
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);

    const partName = `${baseName}.part${partIndex}`;
    const partPath = path.join(outDir, partName);
    fs.writeFileSync(partPath, chunk);
    parts.push({ name: partName, size: bytesRead });
    offset += bytesRead;
    partIndex++;
  }
  fs.closeSync(fd);

  const finalHash = hash.digest('hex');
  console.log(`Split ${path.basename(srcPath)} (${totalSize} bytes) into ${parts.length} parts. SHA256: ${finalHash}`);
  return { totalSize, sha256: finalHash, parts };
}

const outDir = path.resolve('release', 'bin');
const exeName = 'Atriowings Billing Software Setup 0.1.0.exe';
const zipName = 'Atriowings-Billing-Windows-Setup.zip';
const apkName = 'Atriowings-Billing.apk';

const exeSrc = path.resolve('release', exeName);
const zipSrc = path.resolve('release', zipName);
const apkSrc = fs.existsSync(path.resolve('release', apkName))
  ? path.resolve('release', apkName)
  : path.resolve('release', 'A2Z-Billing.apk');

// Remove stale part files before writing fresh split chunks
if (fs.existsSync(outDir)) {
  for (const entry of fs.readdirSync(outDir)) {
    if (/^(a2z-|atriowings-).+\.part\d+$/.test(entry)) {
      fs.unlinkSync(path.join(outDir, entry));
    }
  }
}

console.log('Splitting files for Git distribution...');
const exeMeta = splitFile(exeSrc, outDir, 'atriowings-setup');
const zipMeta = splitFile(zipSrc, outDir, 'atriowings-zip');
const apkMeta = splitFile(apkSrc, outDir, 'atriowings-apk');

const manifest = {
  version: '0.1.0',
  exe: {
    fileName: exeName,
    ...(exeMeta || {}),
  },
  zip: {
    fileName: zipName,
    ...(zipMeta || {}),
  },
  apk: {
    fileName: apkName,
    ...(apkMeta || {}),
  },
};

fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log('✅ Split complete. Manifest created at release/bin/manifest.json');
