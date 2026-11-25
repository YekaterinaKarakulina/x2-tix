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

// The buyers' page: the hall of one event, as a buyer at its box office sees it.
//
// ?event=<id> names the event; without it the page follows the first event on sale in the
// catalog.  window.service holds the client, so the browser's console can read what the page
// knows: the events, the sold seats, the counts and this page's requests.
import { SameOriginGw, Service } from './service'
import { HallView } from './view'
import './style.css'

const service = new Service(SameOriginGw(), new URLSearchParams(location.search).get('event') ?? '')
new HallView(document.getElementById('app')!, service)
;(window as unknown as { service: Service }).service = service
service.start()
