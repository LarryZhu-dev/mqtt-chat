import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';
const chrome = process.env.CHROME_PATH || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '');
export default defineConfig({
  testDir:'tests/e2e', globalSetup:'./tests/e2e/localEnvironment.ts', workers:1, timeout:90000, retries:0,
  outputDir:'node_modules/.cache/mqtt-chat-playwright',
  use: {browserName:'chromium', ignoreHTTPSErrors:true, permissions:['microphone','camera'],
    launchOptions:{executablePath:chrome && existsSync(chrome) ? chrome : undefined,
      args:['--ignore-certificate-errors','--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--auto-select-desktop-capture-source=Entire screen','--autoplay-policy=no-user-gesture-required']}}
});
