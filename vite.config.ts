// Copyright (C) 2026 AlgoX2 Corp
//
// License: Apache
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
// The x2-tix build: the buyers' page and the admin page.

import { defineConfig } from 'vite'

// The page dials its gateway at its own origin, /.well-known/x2.  In production Caddy
// serves the page and relays that path to X2.  The dev server relays it to TIX_GW, an
// X2 console or gateway URL, by default the demo server.
const GW = process.env.TIX_GW ?? 'https://2-29-187-39.sslip.io'
// The dev server relays /api to the front: TIX_API, by default the demo server's.
const API = process.env.TIX_API ?? 'https://tix.2-29-187-39.sslip.io'

export default defineConfig(({ command }) => {
  if (command === 'serve') {
    console.log(`x2-tix: relaying /.well-known/x2 to ${GW}`)
  }
  return {
    base: './',
    server: {
      strictPort: true,
      host: '127.0.0.1',
      port: Number(process.env.TIX_PORT ?? 5194),
      proxy: {
        '/.well-known/x2': { target: GW, ws: true, changeOrigin: true, secure: true },
        '/api': { target: API, changeOrigin: true, secure: true },
      },
    },
    // two pages: the buyers' (index.html) and the operators' (admin/index.html)
    build: { target: 'esnext', rollupOptions: { input: { main: 'index.html', admin: 'admin/index.html' } } },
  }
})
