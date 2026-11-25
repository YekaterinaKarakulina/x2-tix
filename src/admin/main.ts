// The admin page.  It opens at the link `tix adminlink` prints on the server, /admin/#op=<token>:
// it keeps the token of the X2 user ops in the tab's session storage and removes it from the
// address bar.  It asks once for the operator's name, which the journal records with each
// version the operator writes; the token, not the name, is what X2 checks.

import { SameOriginGw } from '../service'
import { AdminService } from './service'
import { AdminView } from './view'
import './style.css'

const TOKEN_KEY = 'x2tix.op'
const NAME_KEY = 'x2tix.opname'
const root = document.getElementById('admin')!

// #op=<token>, optionally &by=<name>, which spares the question
const hash = /^#op=([^&]+)(?:&by=(.+))?$/.exec(location.hash)
if (hash) {
  sessionStorage.setItem(TOKEN_KEY, decodeURIComponent(hash[1]))
  if (hash[2]) sessionStorage.setItem(NAME_KEY, decodeURIComponent(hash[2]))
  history.replaceState(null, '', location.pathname + location.search)
}
const token = sessionStorage.getItem(TOKEN_KEY) ?? ''
let name = sessionStorage.getItem(NAME_KEY) ?? ''

if (!token) {
  root.innerHTML = `<div class="signin"><h1>x2-tix admin</h1>
    <p>Open the admin link the server prints:</p>
    <pre>ssh root@&lt;server&gt; tix adminlink</pre>
    <p>It holds the operator's token: keep it to yourself.</p></div>`
} else {
  if (!name) {
    name = (prompt('Your name, for the journal of changes:') ?? '').trim() || 'operator'
    sessionStorage.setItem(NAME_KEY, name)
  }
  const svc = new AdminService(SameOriginGw(), token, name)
  new AdminView(root, svc)
  ;(window as unknown as { admin: AdminService }).admin = svc
  svc.start()
}
