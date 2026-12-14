/// <reference types="vitest/config" />
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  // iPhone 7 stays on iOS 15 (Safari 15). Vite 8's default target is Safari/iOS 16.4, so name 15 explicitly.
  build: { target: ['es2020', 'safari15', 'ios15', 'chrome111', 'edge111', 'firefox114'] },
  // Test-only HTTPS preview for a real iPhone (`npm run preview:iphone` + a temporary tunnel, see
  // docs/face-kiosk-iphone-preview-th.md). `vite preview` is never used in production (Render serves dist/).
  // The local TEST Supabase is reached through the same origin under /sb, so only one URL is exposed.
  preview: {
    allowedHosts: ['.trycloudflare.com'],
    proxy: {
      '/sb': {
        target: process.env.PREVIEW_SUPABASE_TARGET ?? 'http://127.0.0.1:54321',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/sb/, ''),
      },
    },
  },
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['apple-touch-icon.png'],
      manifest: {
        name: 'QSPD Staff',
        short_name: 'QSPD Staff',
        description: 'ลงเวลาทำงานพนักงาน QSPD',
        lang: 'th',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#f4f6f8',
        theme_color: '#0f2a44',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        // Cache only the app shell. Supabase API calls and selfies are never cached on the phone.
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/sb\//],
        globPatterns: ['**/*.{js,css,html,png,svg,webmanifest,woff2}'],
        // The face engine (about 1.5 MB) is for the kiosk only; employees' phones never pre-download it.
        globIgnores: ['**/human.esm-*.js', 'face-models/**'],
        runtimeCaching: [],
      },
    }),
  ],
  test: {
    include: ['tests/**/*.test.ts'],
  },
})
