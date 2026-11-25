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

// The buyers' site: the home page lists the events on sale (home.ts); ?event=<id> opens an
// event's page, its hall with prices, the cart and the buyer's tickets (view.ts).
// window.service holds the client, so the browser's console can read what the page knows.
import { SameOriginGw, Service } from './service'
import { HomeView } from './home'
import { EventView } from './view'
import './style.css'

const event = new URLSearchParams(location.search).get('event') ?? ''
const service = new Service(SameOriginGw(), event)
const root = document.getElementById('app')!
if (event) {
  new EventView(root, service)
} else {
  new HomeView(root, service)
}
;(window as unknown as { service: Service }).service = service
service.start()
