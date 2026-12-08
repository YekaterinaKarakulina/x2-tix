// How an order gets paid: the front's one seam to a payment provider.
//
// The front holds the seats, then hands the order to the payment adapter FRONT_PAYMENT names.
// start() either settles at once ({ paid: true }, as the demo adapter does) or sends the buyer to
// the provider's page ({ redirect: <url> }).  A provider then tells the front the outcome on
// POST /api/payments/<adapter>/webhook, which webhook() reads into the order it paid or failed;
// the front confirms a paid order, which sells its seats, and releases a failed one.  A hold
// that no payment settles in its time the front releases on its own.  The adapter never sees a
// card: the provider's page takes it.
//
// To add a provider, implement PaymentAdapter in a file of its own and name it in ADAPTERS:
//
//   start: create the provider's payment for order.total in order.currency, with order.id in
//          its metadata and https://<site>/?event=<event>&order=<id> as the return address, and
//          return { redirect: <the provider's page> }
//   webhook: check the provider's signature on the body with its secret, and return
//          { order: <the id from the metadata>, paid: <whether the payment succeeded> }, or null
//          for an event the front ignores
//
// The README's "Payments" section walks through Stripe.

export interface PayableOrder {
  id: string
  event: string
  total: number // in whole units of the currency
  currency: string
  seats: { seat: number; label: string; price: number }[]
  email: string // where the provider sends its receipt; the front keeps it in memory alone
}

export type StartResult = { paid: true } | { redirect: string }

export interface PaymentAdapter {
  name: string
  start(order: PayableOrder): Promise<StartResult>
  webhook?(body: Buffer, headers: Record<string, string | string[] | undefined>): Promise<{ order: string; paid: boolean } | null>
}

// The demo: every order is paid the moment the buyer asks.  It shows the whole sale with no
// provider and no money; a real sale names another adapter.
export const DemoPayments: PaymentAdapter = {
  name: 'demo',
  async start() {
    return { paid: true }
  },
}

export const ADAPTERS: Record<string, PaymentAdapter> = { demo: DemoPayments }
