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
// From x2 ts/samp_tix/src/main.ts (SDK 0.2.1).
//

// The page: a fan at the box office of the concert, and the hall it draws.
//
// Opened at #op=<token>, the page is the operator's: it keeps the token in the tab's session
// storage, removes it from the address bar, signs in with it, and shows the operator's panel
// (operator.ts) beside the hall.  Any other page is a viewer's, which signs in as anon.
//
// window.service holds the client, so the browser's console can read what the
// page knows: the sold seats, the counts and this page's requests.
import { OperatorPanel } from './operator'
import { SameOriginGw, Service } from './service'
import { HallView } from './view'
import './style.css'

const OP_KEY = 'x2tix.op'
const hash = /^#op=(.+)$/.exec(location.hash)
if (hash) {
  sessionStorage.setItem(OP_KEY, decodeURIComponent(hash[1]))
  history.replaceState(null, '', location.pathname + location.search)
}
const token = sessionStorage.getItem(OP_KEY) ?? ''

const service = new Service(SameOriginGw(), token)
new HallView(document.getElementById('app')!, service)
if (service.operator) {
  document.body.classList.add('op')
  const aside = document.createElement('aside')
  aside.className = 'ops'
  document.body.append(aside)
  new OperatorPanel(aside, service)
}
;(window as unknown as { service: Service }).service = service
service.start()
