'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, Check, CircleHelp, Clock3, LoaderCircle, LogOut, MapPin, Plus, RotateCcw, ShieldCheck, ShoppingBag, Sparkles, Utensils } from 'lucide-react';

type ChatActivity = { tool: string; status: 'running' | 'success' | 'error'; result?: unknown };
type ChatMessage = { id: string; role: 'user' | 'assistant'; text: string; activity: ChatActivity[] };
type Preview = Record<string, unknown>;
type User = { name: string | null; email: string; profile?: { city: string | null } | null };
type AgentEvent = Record<string, unknown>;

const formatMoney = (cents: unknown) => typeof cents === 'number'
  ? new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(cents / 100)
  : 'Unavailable';
const toolLabels: Record<string, string> = {
  search_restaurants: 'Searching restaurants', get_menu: 'Checking the live menu', add_to_cart: 'Updating your cart',
  update_cart_item: 'Updating your cart', remove_from_cart: 'Updating your cart', clear_cart: 'Clearing your cart',
  view_cart: 'Reading your cart', preview_order: 'Calculating a server-priced preview', track_order: 'Checking order status', cancel_order: 'Requesting cancellation',
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function AuthPanel({ onSignedIn }: { onSignedIn: (user: User) => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError('');
    try {
      const response = await fetch(`/api/auth/${mode}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password, ...(mode === 'signup' ? { name } : {}) }),
      });
      const body = await response.json() as { user?: User; error?: { message?: string } };
      if (!response.ok || !body.user) throw new Error(body.error?.message ?? 'Could not sign in.');
      onSignedIn(body.user);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not sign in.');
    } finally {
      setBusy(false);
    }
  }
  return <main className="auth-shell">
    <div className="auth-art"><div className="brand-mark"><Utensils size={19} /><span>Twiggy Genie</span></div><div className="hero-copy"><span className="eyebrow">A little help with what's for dinner</span><h1>Good food starts with a good conversation.</h1><p>Find something you'll love, build your cart, and keep every order decision in your hands.</p><div className="hero-orbit"><div className="orbit-card orbit-one"><span>LIVE CATALOG</span><strong>Menus checked fresh</strong><small>Recommendations come from real catalog results</small></div><div className="orbit-card orbit-two"><ShieldCheck size={17} /><span>Diet and allergen checks stay on</span></div><Sparkles className="orbit-spark" size={24} /></div></div><span className="auth-footnote">Thoughtful choices, served simply.</span></div>
    <section className="auth-form-wrap"><div className="auth-form-card"><div className="mobile-brand"><div className="brand-dot"><Utensils size={16} /></div><span>Twiggy Genie</span></div><span className="eyebrow">YOUR TABLE, YOUR CALL</span><h2>{mode === 'login' ? 'Welcome back' : 'Create your account'}</h2><p className="muted">{mode === 'login' ? 'Sign in to pick up where you left off.' : 'Create an account to chat with your Genie.'}</p>
      <form onSubmit={(event) => void submit(event)} className="auth-form">{mode === 'signup' && <label>Your name<input value={name} onChange={(event) => setName(event.target.value)} autoComplete="name" maxLength={120} required /></label>}<label>Email<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="email" required /></label><label>Password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} minLength={mode === 'signup' ? 12 : 1} maxLength={128} required /></label>
      {error && <p className="form-error" role="alert">{error}</p>}<button className="primary-button auth-submit" disabled={busy}>{busy ? <LoaderCircle className="spin" size={17} /> : null}{mode === 'login' ? 'Sign in' : 'Create account'}<ArrowUp size={17} /></button></form>
      <p className="switch-auth">{mode === 'login' ? 'New to Twiggy Genie?' : 'Already have an account?'} <button onClick={() => { setMode(mode === 'login' ? 'signup' : 'login'); setError(''); }}>{mode === 'login' ? 'Create an account' : 'Sign in'}</button></p><div className="secure-note"><ShieldCheck size={16} /> Your session stays private and secure.</div>
    </div></section>
  </main>;
}

function CatalogCards({ activity }: { activity: ChatActivity }) {
  const result = asRecord(activity.result);
  if (!result) return null;
  const error = asRecord(result);
  if (activity.status === 'error') return <div className="tool-error"><strong>{typeof error?.['code'] === 'string' ? error['code'] : 'Could not complete'}</strong><span>{typeof error?.['message'] === 'string' ? error['message'] : 'Please try again.'}</span></div>;
  if (activity.tool === 'preview_order') return null;
  const rows = Array.isArray(result['items']) ? result['items'] : null;
  if (activity.tool === 'view_cart' && rows) return <div className="cart-inline"><div className="cart-inline-title"><ShoppingBag size={15} /> Cart {typeof result['restaurant'] === 'object' && result['restaurant'] !== null ? `- ${(result['restaurant'] as Record<string, unknown>)['name'] ?? ''}` : ''}</div>{rows.length === 0 ? <p>Your cart is empty.</p> : rows.map((value) => { const row = asRecord(value); return row ? <div className="cart-line" key={String(row['dishId'])}><span>{String(row['quantity'] ?? 1)} x {String(row['name'] ?? 'Dish')}</span><b>{formatMoney(row['lineTotalCents'])}</b></div> : null; })}<div className="cart-subtotal"><span>Subtotal</span><b>{formatMoney(result['subtotalCents'])}</b></div></div>;
  if (rows) return <div className="result-grid">{rows.slice(0, 8).map((value, index) => { const row = asRecord(value); if (!row) return null; const isRestaurant = typeof row['dishCount'] === 'number'; return <div className="result-card" key={String(row['id'] ?? index)}><div className="result-icon"><Utensils size={16} /></div><div className="result-copy"><strong>{String(row['name'] ?? 'Catalog item')}</strong><small>{isRestaurant ? `${String(row['city'] ?? 'City')} - ${String(row['dishCount'])} dishes` : `${row['vegType'] === 'veg' ? 'Vegetarian' : row['vegType'] === 'egg' ? 'Eggetarian' : row['vegType'] === 'nonveg' ? 'Non-vegetarian' : 'Diet classification unavailable'}${row['isJainFriendly'] === true ? ' - Jain-friendly' : ''}`}</small></div><b className="result-price">{isRestaurant ? (typeof row['rating'] === 'number' ? `Rating ${row['rating'].toFixed(1)}` : 'Restaurant') : formatMoney(row['priceCents'])}</b></div>; })}</div>;
  if (typeof result['status'] === 'string' && activity.tool === 'track_order') return <div className="status-chip"><span className="status-pulse" />Order status <b>{result['status']}</b><small>{result['simulated'] === true ? 'Simulated tracking' : 'Confirmed by commerce service'}</small></div>;
  if (activity.tool === 'add_to_cart' || activity.tool === 'update_cart_item' || activity.tool === 'remove_from_cart' || activity.tool === 'clear_cart') return <div className="success-chip"><Check size={15} />Cart updated from the commerce service</div>;
  return null;
}

function OrderPreview({ preview, conversationId, onApproval, busy }: { preview: Preview; conversationId: string | null; onApproval: (action: 'approve' | 'confirm_high_value', preview: Preview) => void; busy: boolean }) {
  const confirmationId = typeof preview['confirmationId'] === 'string' ? preview['confirmationId'] : null;
  const items = Array.isArray(preview['items']) ? preview['items'] : [];
  const rejections = Array.isArray(preview['rejections']) ? preview['rejections'] : [];
  const highValue = preview['requiresHighValueConfirmation'] === true;
  const userApproved = preview['userApproved'] === true;
  const restaurant = asRecord(preview['restaurant']);
  return <section className="preview-card"><div className="preview-heading"><div className="preview-icon"><ShoppingBag size={18} /></div><div><span className="eyebrow">SERVER-PRICED PREVIEW</span><h3>Review your order</h3></div><span className="secure-pill"><ShieldCheck size={13} /> Checked</span></div>
    {restaurant && <p className="preview-restaurant">{String(restaurant['name'] ?? 'Restaurant')} - {String(restaurant['city'] ?? '')}</p>}
    <div className="preview-items">{items.map((value, index) => { const row = asRecord(value); return row ? <div className="preview-item" key={`${String(row['dishId'])}-${index}`}><span>{String(row['quantity'] ?? 1)} x {String(row['name'] ?? 'Dish')}</span><span>{formatMoney(row['lineTotalCents'])}</span></div> : null; })}</div>
    <div className="preview-item"><span>Subtotal</span><span>{formatMoney(preview['subtotalCents'])}</span></div><div className="preview-item"><span>Delivery</span><span>{formatMoney(preview['deliveryFeeCents'])}</span></div><div className="preview-total"><span>Total</span><strong>{formatMoney(preview['totalCents'])}</strong></div>
    <div className="preview-eta"><Clock3 size={15} /> Estimated delivery {typeof preview['deliveryEtaMinutes'] === 'number' ? `in ${preview['deliveryEtaMinutes']} min` : 'time unavailable'}</div>
    {rejections.length > 0 && <div className="rejection-list">{rejections.map((value, index) => { const rejection = asRecord(value); return rejection ? <p key={`${String(rejection['code'])}-${index}`}><CircleHelp size={14} /><span><b>{String(rejection['code'] ?? 'ORDER_CHECK')}</b> {String(rejection['message'] ?? 'This order needs attention.')}</span></p> : null; })}</div>}
    {confirmationId && conversationId && <div className="approval-zone">{highValue && userApproved ? <><p className="approval-copy">You approved this preview. A second confirmation is required because this order exceeds INR 2,000.</p><button className="primary-button approval-button" disabled={busy} onClick={() => onApproval('confirm_high_value', preview)}><ShieldCheck size={17} /> Confirm over INR 2,000 and place order</button></> : <><p className="approval-copy">This preview does not place an order. Review the itemized total before approving.</p><button className="primary-button approval-button" disabled={busy} onClick={() => onApproval('approve', preview)}><Check size={17} /> Approve this exact order</button></>}</div>}
  </section>;
}

export default function GenieChat() {
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [order, setOrder] = useState<Record<string, unknown> | null>(null);
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void fetch('/api/auth/me', { cache: 'no-store' }).then(async (response) => {
      if (response.ok) { const body = await response.json() as { user?: User }; if (body.user) setUser(body.user); }
    }).catch(() => undefined).finally(() => setAuthLoading(false));
  }, []);
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }); }, [messages, preview]);

  function signedIn(nextUser: User) {
    setUser(nextUser); setMessages([]); setConversationId(null); setPreview(null); setOrder(null); setAuthError('');
  }

  async function signOut() {
    await fetch('/api/auth/logout', { method: 'POST' }).catch(() => undefined);
    setUser(null); setMessages([]); setConversationId(null); setPreview(null); setOrder(null);
  }

  async function sendMessage(value: string) {
    const message = value.trim();
    if (!message || busy) return;
    setInput(''); setBusy(true); setStatusMessage('Connecting to your live Twiggy tools...'); setPreview(null); setOrder(null);
    const id = crypto.randomUUID();
    setMessages((current) => [...current, { id, role: 'user', text: message, activity: [] }, { id: `${id}-assistant`, role: 'assistant', text: '', activity: [] }]);
    try {
      const response = await fetch('/api/genie/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message, ...(conversationId ? { conversationId } : {}) }) });
      if (!response.ok || !response.body) {
        const body = await response.json().catch(() => null) as { error?: { message?: string } } | null;
        throw new Error(body?.error?.message ?? 'Genie could not process that request.');
      }
      const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = '';
      while (true) {
        const next = await reader.read(); if (next.done) break; buffer += decoder.decode(next.value, { stream: true });
        const lines = buffer.split('\n'); buffer = lines.pop() ?? '';
        for (const line of lines) if (line.trim()) handleAgentEvent(JSON.parse(line) as AgentEvent, `${id}-assistant`);
      }
      if (buffer.trim()) handleAgentEvent(JSON.parse(buffer) as AgentEvent, `${id}-assistant`);
    } catch (reason) {
      const messageText = reason instanceof Error ? reason.message : 'Genie could not process that request.';
      setMessages((current) => current.map((item) => item.id === `${id}-assistant` ? { ...item, text: messageText } : item));
    } finally { setBusy(false); setStatusMessage(''); }
  }

  function handleAgentEvent(event: AgentEvent, assistantId: string) {
    if (event['type'] === 'conversation' && typeof event['conversationId'] === 'string') { setConversationId(event['conversationId']); return; }
    if (event['type'] === 'checkout-invalidated') { setPreview(null); setStatusMessage('Your cart changed. Request a fresh order preview before approving.'); return; }
    if (event['type'] === 'text' && typeof event['text'] === 'string') { setMessages((current) => current.map((item) => item.id === assistantId ? { ...item, text: item.text + event['text'] as string } : item)); return; }
    if (event['type'] === 'activity' && typeof event['tool'] === 'string') {
      setMessages((current) => current.map((item) => item.id === assistantId ? { ...item, activity: [...item.activity, { tool: event['tool'] as string, status: 'running' }] } : item));
      return;
    }
    if (event['type'] === 'tool-result' && typeof event['tool'] === 'string') {
      const toolName = event['tool']; const toolResult = event['result'];
      setMessages((current) => current.map((item) => {
        if (item.id !== assistantId) return item;
        const activity = [...item.activity]; let at = -1; for (let index = activity.length - 1; index >= 0; index -= 1) { if (activity[index]?.tool === toolName && activity[index]?.status === 'running') { at = index; break; } }
        if (at >= 0) activity[at] = { tool: toolName, status: event['status'] === 'error' ? 'error' : 'success', result: toolResult };
        return { ...item, activity };
      }));
      if (toolName === 'preview_order') { const value = asRecord(toolResult); if (value) setPreview(value); }
      return;
    }
    if (event['type'] === 'error' && typeof event['message'] === 'string') setMessages((current) => current.map((item) => item.id === assistantId ? { ...item, text: item.text || event['message'] as string } : item));
  }

  async function approveOrder(action: 'approve' | 'confirm_high_value', approvedPreview: Preview) {
    if (!conversationId || checkoutBusy) return;
    const confirmationId = approvedPreview['confirmationId'];
    if (typeof confirmationId !== 'string') return;
    const highValueConfirmationToken = approvedPreview['highValueConfirmationToken'];
    const approvalProof = approvedPreview['approvalProof'];
    setCheckoutBusy(true); setAuthError('');
    try {
      const response = await fetch('/api/genie/approve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        conversationId,
        confirmationId,
        action,
        ...(typeof highValueConfirmationToken === 'string' ? { highValueConfirmationToken } : {}),
        ...(typeof approvalProof === 'string' ? { approvalProof } : {}),
      }) });
      const body = await response.json() as { requiresHighValueConfirmation?: boolean; approvalProof?: string; message?: string; order?: Record<string, unknown>; error?: { message?: string } };
      if (!response.ok) throw new Error(body.error?.message ?? 'The order was not confirmed.');
      if (body.requiresHighValueConfirmation) {
        if (typeof body.approvalProof !== 'string') throw new Error('The approval could not be verified. Request a fresh preview.');
        setPreview((current) => current ? { ...current, userApproved: true, approvalProof: body.approvalProof } : current);
        setStatusMessage(body.message ?? 'A second confirmation is required.');
      } else if (body.order) {
        setOrder(body.order); setPreview(null); setStatusMessage('Order confirmed by the commerce service.');
      } else throw new Error('The commerce service did not confirm the order.');
    } catch (reason) { setPreview(null); setAuthError(reason instanceof Error ? reason.message : 'The order was not confirmed. Request a fresh preview before trying again.'); }
    finally { setCheckoutBusy(false); }
  }

  function newConversation() { setMessages([]); setConversationId(null); setPreview(null); setOrder(null); setStatusMessage(''); }
  if (authLoading) return <main className="loading-screen"><LoaderCircle className="spin" size={24} /><span>Getting your table ready...</span></main>;
  if (!user) return <AuthPanel onSignedIn={signedIn} />;

  return <main className="app-shell"><header className="topbar"><div className="brand-lockup"><div className="brand-dot"><Utensils size={17} /></div><span>Twiggy <b>Genie</b></span><Sparkles className="brand-spark" size={16} /></div><div className="topbar-right"><span className="city-label"><MapPin size={14} />{user.profile?.city ?? 'Your city'}</span><div className="user-avatar">{(user.name ?? user.email).slice(0, 1).toUpperCase()}</div><button className="icon-button" onClick={() => void signOut()} aria-label="Sign out" title="Sign out"><LogOut size={17} /></button></div></header>
    <div className="workspace"><aside className="sidebar"><div className="sidebar-label">YOUR GENIE</div><button className="new-chat-button" onClick={newConversation}><Plus size={16} /> New conversation</button><div className="sidebar-prompt-label">TRY ASKING</div><button className="prompt-link" onClick={() => void sendMessage('Find vegetarian restaurants near me.')}>Find vegetarian spots <ArrowDown size={14} /></button><button className="prompt-link" onClick={() => void sendMessage('Show me paneer dishes under INR 300.')}>Paneer under INR 300 <ArrowDown size={14} /></button><button className="prompt-link" onClick={() => void sendMessage('Show my cart.')}>Show my cart <ArrowDown size={14} /></button><div className="sidebar-bottom"><div className="safety-badge"><ShieldCheck size={17} /><div><b>Your choices come first</b><span>Food safety checks stay on.</span></div></div><span className="sidebar-greeting">Made for a good meal.</span></div></aside>
    <section className="chat-column"><div className="chat-heading"><div><div className="online-label"><span className="online-dot" /> READY WHEN YOU ARE</div><h1>A meal, your way.</h1><p>Tell me what sounds good. I'll check the live menu and keep you in control.</p></div><button className="clear-chat" onClick={newConversation}><RotateCcw size={15} /> New chat</button></div>
      <div className="messages-area">{messages.length === 0 && <div className="welcome-card"><Sparkles size={21} /><div className="welcome-plate"><Utensils size={25} /></div><h2>What are you in the mood for?</h2><p>I can search real restaurants, check menus, and help you manage your cart. You decide whether to place an order.</p><div className="suggestion-row"><button onClick={() => void sendMessage('Find vegetarian restaurants near me.')}><Sparkles size={11} />Veg options</button><button onClick={() => void sendMessage('Show me paneer dishes under INR 300.')}><Sparkles size={11} />Paneer under INR 300</button><button onClick={() => void sendMessage('Show my cart.')}><ShoppingBag size={11} />My cart</button></div></div>}
      {messages.map((message) => <article className={`chat-message ${message.role}`} key={message.id}><div className={`message-avatar ${message.role}`}>{message.role === 'assistant' ? <Sparkles size={16} /> : (user.name ?? user.email).slice(0, 1).toUpperCase()}</div><div className="message-body"><div className="message-author">{message.role === 'assistant' ? 'Genie' : 'You'}<span>{message.role === 'assistant' ? '- your food companion' : ''}</span></div>{message.text && <p className="message-text">{message.text}</p>}{message.activity.length > 0 && <div className="activity-list">{message.activity.map((activity, index) => <div className={`activity-item ${activity.status}`} key={`${activity.tool}-${index}`}><span className="activity-icon">{activity.status === 'running' ? <LoaderCircle size={13} className="spin" /> : activity.status === 'error' ? '!' : <Check size={13} />}</span><span>{toolLabels[activity.tool] ?? activity.tool}</span>{activity.status === 'running' && <small>Working</small>}<CatalogCards activity={activity} /></div>)}</div>}</div></article>)}
      {preview && <OrderPreview preview={preview} conversationId={conversationId} onApproval={(action, approvalPreview) => void approveOrder(action, approvalPreview)} busy={checkoutBusy} />}
      {order && <section className="order-confirmed"><div className="confirmed-mark"><Check size={19} /></div><div><span className="eyebrow">CONFIRMED BY COMMERCE SERVICE</span><h3>Your order is placed</h3><p>Order <b>{String(order['id'])}</b> - {String(order['status'])}</p><p className="order-total">{formatMoney(order['totalCents'])}</p></div></section>}
      {statusMessage && <div className="status-message"><Clock3 size={15} />{statusMessage}</div>}{authError && <div className="status-message error" role="alert">{authError}</div>}<div ref={endRef} /></div>
      <div className="composer-wrap">{statusMessage && <div className="composer-status"><span className="online-dot" />{statusMessage}</div>}{busy && <div className="composer-status"><LoaderCircle size={14} className="spin" />{statusMessage || 'Genie is working through your request...'}</div>}<form className="composer" onSubmit={(event) => { event.preventDefault(); void sendMessage(input); }}><textarea aria-label="Message Genie" value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void sendMessage(input); } }} placeholder="Ask Genie about dinner..." rows={1} maxLength={4000} disabled={busy} /><button className="send-button" aria-label="Send message" disabled={busy || !input.trim()}><ArrowUp size={19} /></button></form><div className="composer-foot"><span><ShieldCheck size={13} />Safety checks always apply</span><span>Genie checks before it suggests</span></div></div>
    </section><aside className="right-rail"><div className="rail-card rail-tip"><div className="tip-icon"><Sparkles size={17} /></div><span className="eyebrow">YOUR GENIE CAN</span><h3>Keep up with your cravings.</h3><p>Ask for a cuisine, dietary preference, or a budget and I'll search the actual menu.</p></div><div className="rail-card"><div className="rail-title"><ShoppingBag size={16} /><b>Order, on your terms</b></div><p>Adding to your cart never places an order. You'll review a server-priced preview and approve it yourself.</p><div className="rail-step"><span>1</span><span>Build your cart</span></div><div className="rail-step"><span>2</span><span>Review exact total</span></div><div className="rail-step"><span>3</span><span>Approve when ready</span></div></div><div className="rail-note"><ShieldCheck size={17} /><span>Dietary, allergen, and budget rules are checked by the commerce service.</span></div></aside></div>
  </main>;
}


