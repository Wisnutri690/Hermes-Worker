import readline from 'node:readline/promises';
import type { BrowserContext } from 'playwright';
import { config, ensureProjectDirs, getProfileProxy, launchPersistentBrowser } from './config';
import { postToFacebookGroup } from './poster';

async function main(): Promise<void> {
  ensureProjectDirs();

  if (!config.targetGroupUrl || !config.targetGroupUrl.toLowerCase().includes('facebook.com')) {
    console.error(
      '[test-post] ERROR: TARGET_GROUP_URL belum diisi atau tidak valid di .env. ' +
        'Silakan isi URL grup Facebook target (contoh: https://www.facebook.com/groups/123456789/) lalu coba lagi.'
    );
    process.exit(1);
  }

  const proxy = getProfileProxy(config.profileName);

  console.log(
    `[test-post] Menjalankan PoC dengan profile "${config.profileName}" | DRY_RUN=${config.dryRun} | KEEP_BROWSER_OPEN=${config.keepBrowserOpen}`
  );
  const { context, page } = await launchPersistentBrowser(config.paths.profilePath, proxy);

  let browserClosed = false;
  let failed = false;
  const onContextClose = () => {
    browserClosed = true;
  };
  context.on('close', onContextClose);

  try {
    const caption = [
      `[PoC Test] Uji coba auto-post grup Facebook (${new Date().toLocaleString('id-ID')})`,
      'Mohon abaikan postingan ini — sedang dilakukan verifikasi selector & upload media. BY ANDIKA MUSTIKA',
    ].join('\n');

    await postToFacebookGroup(context, page, {
      profileName: config.profileName,
      groupUrl: config.targetGroupUrl,
      caption,
      imagesDir: config.paths.samplesDir,
      dryRun: config.dryRun,
      logPrefix: '[test-post]',
    });
  } catch (error) {
    failed = true;
    console.error('[test-post] ERROR:', error instanceof Error ? error.message : error);
  } finally {
    if (config.keepBrowserOpen && !browserClosed) {
      await waitForUserOrBrowserClose(context);
    }
    context.off('close', onContextClose);
    await context.close().catch(() => {});
  }

  if (failed) {
    process.exit(1);
  }
}

/**
 * Keep Brave open until the user presses Enter in the terminal or closes the browser window.
 */
async function waitForUserOrBrowserClose(context: BrowserContext): Promise<void> {
  console.log('');
  console.log(
    'Browser dibiarkan terbuka untuk pengecekan. Tekan Enter di terminal atau tutup jendela Brave untuk keluar.'
  );

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const abortController = new AbortController();
  const onAbort = () => {
    abortController.abort();
  };

  context.once('close', onAbort);
  process.once('SIGINT', onAbort);

  try {
    await rl.question('', { signal: abortController.signal });
  } catch (error) {
    const isAbort = error instanceof Error && error.name === 'AbortError';
    if (!isAbort) {
      throw error;
    }
  } finally {
    context.off('close', onAbort);
    process.removeListener('SIGINT', onAbort);
    rl.close();
  }
}

main().catch((error) => {
  console.error('[test-post] ERROR:', error instanceof Error ? error.message : error);
  process.exit(1);
});
