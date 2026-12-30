/**
 * Private channel between the main-world script and the isolated-world content script of ONE frame.
 *
 * DOM events are the only synchronous way between the two worlds, and any page script can dispatch or listen to an
 * event whose name it knows. Both scripts run at document_start, before the first page script, so the content script
 * hands the page script a random suffix right then; every later event name contains it. There is no API to listen to
 * "all events", so a page script can neither read nor forge traffic.
 *
 * Every browser function used after the handshake is captured up front: page scripts may replace
 * window.dispatchEvent, CustomEvent, the `detail` getter, ... and would otherwise read the event names from them.
 * This authenticates the transport only; it cannot protect the main world's own JavaScript realm.
 */
const OFFER = "cetus:offer";
const READY = "cetus:ready";

type Handler = (detail: string) => void;

function wire(target: EventTarget) {
  const add = target.addEventListener.bind(target);
  const remove = target.removeEventListener.bind(target);
  const dispatch = target.dispatchEvent.bind(target);
  const Ev = CustomEvent;
  const getDetail = Object.getOwnPropertyDescriptor(CustomEvent.prototype, "detail")!.get!;
  const apply = Reflect.apply;
  const detailOf = (e: Event): unknown => apply(getDetail, e, []);
  return {
    add, remove, detailOf,
    // null prototype: a getter planted on Object.prototype must not see the init dictionary
    send: (name: string, detail?: string) => { dispatch(new Ev(name, { __proto__: null, detail } as CustomEventInit)); },
    listen: (name: string, fn: Handler) => { add(name, (e) => { const d = detailOf(e); fn(typeof d === "string" ? d : ""); }); },
  };
}

/** main world: accepts exactly one offer */
export function pageChannel(target: EventTarget, on: { cfg: Handler; req: Handler }) {
  const w = wire(target);
  let key: string | null = null;
  const send = (type: "hello" | "res" | "evt", detail?: string) => { if (key) w.send(`cetus:${type}:${key}`, detail); };
  const accept = (e: Event) => {
    const d = w.detailOf(e);
    if (key || typeof d !== "string" || d.length < 32) return;
    key = d;
    w.remove(OFFER, accept);
    w.listen(`cetus:cfg:${key}`, on.cfg);
    w.listen(`cetus:req:${key}`, on.req);
    send("hello");
  };
  w.add(OFFER, accept);
  w.send(READY); // the content script may already be waiting
  return { send };
}

/** isolated world: offers its secret at most until the page script has answered */
export function contentChannel(target: EventTarget, secret: string, on: { hello: () => void; res: Handler; evt: Handler }) {
  const w = wire(target);
  const send = (type: "cfg" | "req", detail: string) => w.send(`cetus:${type}:${secret}`, detail);
  let answered = false;
  const offer = () => w.send(OFFER, secret);
  // a READY is answered once only: answering later ones would hand the secret to whoever asks
  const onReady = () => { if (answered) return; answered = true; w.remove(READY, onReady); offer(); };
  w.listen(`cetus:hello:${secret}`, () => { answered = true; w.remove(READY, onReady); on.hello(); });
  w.listen(`cetus:res:${secret}`, on.res);
  w.listen(`cetus:evt:${secret}`, on.evt);
  w.add(READY, onReady);
  offer(); // the page script may already be listening
  return { send };
}
