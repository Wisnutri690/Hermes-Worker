import fs from 'node:fs';
import { getProfilePath, validateProfileName } from './config';

function main(): void {
  const cliArgs = process.argv.slice(2).filter((arg) => arg !== '--');
  const rawProfileName = cliArgs[0]?.trim();

  if (!rawProfileName) {
    console.error('[reset-profile] ERROR: Nama profil wajib diisi.');
    console.error('[reset-profile] Cara pakai: npm run reset-profile -- <profileName>');
    console.error('[reset-profile] Contoh    : npm run reset-profile -- akun-1');
    process.exit(1);
  }

  const profileName = validateProfileName(rawProfileName);
  const profilePath = getProfilePath(profileName);

  if (fs.existsSync(profilePath)) {
    fs.rmSync(profilePath, { recursive: true, force: true });
    console.log(`[reset-profile] Folder profil dihapus: ./profiles/${profileName}`);
  } else {
    console.log(`[reset-profile] Folder ./profiles/${profileName} belum ada (sudah bersih).`);
  }

  console.log(
    `[reset-profile] Profil "${profileName}" sudah bersih dan siap untuk "npm run login -- ${profileName}".`
  );
}

try {
  main();
} catch (error) {
  console.error(
    '[reset-profile] ERROR:',
    error instanceof Error ? error.message : String(error)
  );
  process.exit(1);
}
