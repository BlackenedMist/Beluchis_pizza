const WIDTH = 32;
const SHOP_TZ = 'Africa/Johannesburg';

function money(v) {
  return `R${Number(v || 0).toFixed(2)}`.replace(/\.00$/, '');
}

function fmtTime(input) {
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) return String(input);
  try {
    return d.toLocaleString('en-ZA', {
      timeZone: SHOP_TZ, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
    });
  } catch {
    return String(input);
  }
}

function padCentre(text, width = WIDTH) {
  const t = String(text);
  if (t.length >= width) return t;
  const pad = width - t.length;
  const left = Math.floor(pad / 2);
  return ' '.repeat(left) + t + ' '.repeat(pad - left);
}

// Break long tokens (URLs, long street names) instead of dropping the tail.
// Indent is accounted for so wrapped address lines still fit the paper.
function wrap(text, width = WIDTH, indent = '') {
  const avail = Math.max(1, width - indent.length);
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const out = [];
  let cur = '';
  const flush = () => {
    if (cur) { out.push(indent + cur); cur = ''; }
  };
  for (const word of words) {
    let w = word;
    while (w.length > avail) {
      flush();
      out.push(indent + w.slice(0, avail));
      w = w.slice(avail);
    }
    if (!w) continue;
    const next = cur ? `${cur} ${w}` : w;
    if (next.length > avail) { flush(); cur = w; } else { cur = next; }
  }
  flush();
  return out.length ? out : [''];
}

function paymentLabel(order) {
  if (order.paymentMethod === 'cod_cash') return 'CASH ON DELIVERY';
  if (order.paymentMethod === 'cod_card') return 'CARD ON DELIVERY';
  if (order.paymentMethod === 'pay_at_counter') return 'PAY AT COUNTER';
  if (order.paymentMethod === 'payfast' || order.paymentMethod === 'paygate') {
    if (order.paymentStatus === 'paid') return 'PAID ONLINE';
    if (order.paymentStatus === 'failed') return 'PAYMENT FAILED';
    return 'PAYMENT PENDING';
  }
  return '';
}

function distanceLabel(order) {
  const raw = order.deliveryDistance;
  if (raw == null || raw === '') return '';
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return '';
  return `Distance: ${n >= 100 ? n.toFixed(0) : n.toFixed(1)} km`;
}

function deliveryFeeLabel(order) {
  const fee = Number(order.deliveryFee || 0);
  const status = String(order.deliveryStatus || '').trim();
  if (fee > 0) return `Delivery fee: ${money(fee)}`;
  if (/^free$/i.test(status)) return 'Delivery: FREE';
  if (status) return `Delivery: ${status}`;
  return '';
}

const rule = { text: '-'.repeat(WIDTH), align: 'center' };

function extraLabel(extra) {
  if (!extra || typeof extra !== 'object') return extra == null ? '' : String(extra);
  const label = extra.name || (extra.itemId != null ? `Item #${extra.itemId}` : '');
  if (!label) return '';
  if (/^(FREE|PAID)\b/i.test(label)) return label;
  if (extra.free === true) return `FREE \u2014 ${label}`;
  if (extra.paid === true) return `PAID \u2014 ${label}`;
  return label;
}

function customerName(customer) {
  if (!customer) return '';
  return [customer.firstName, customer.lastName].filter(Boolean).join(' ');
}

export function buildReceipt(order) {
  const segs = [];
  segs.push({ text: padCentre("BELUCHI'S PIZZAS"), align: 'center', bold: true });
  segs.push({ text: padCentre('Online order: www.beluchispizza.com'), align: 'center' });
  segs.push({ text: padCentre('Phone: 023 347 5448'), align: 'center' });
  segs.push({ text: padCentre('VAT #: 4550257150'), align: 'center' });
  segs.push({ text: padCentre('KITCHEN SLIP'), align: 'center' });
  segs.push(rule);
  segs.push({ text: `ORDER #${order.dailyNumber || order.id}`, align: 'center', bold: true, size: 2 });
  segs.push(rule);
  segs.push({ text: `Type: ${order.deliveryAddress ? 'DELIVERY' : 'COLLECTION'}`, bold: true });
  segs.push({ text: `Time: ${fmtTime(order.createdAt)}` });
  const pay = paymentLabel(order);
  if (pay) segs.push({ text: `Payment: ${pay}` });
  segs.push(rule);

  // Customer and delivery information belongs at the top of the slip, where
  // the kitchen and driver look first. Everything needed for a delivery is
  // grouped in one labelled block; collection orders get the same contact
  // block without the delivery-only lines.
  const isDelivery = Boolean(order.deliveryAddress);
  const name = customerName(order.customer);
  const tel = order.customer?.cellphone;
  if (isDelivery || name || tel) {
    segs.push({ text: padCentre(isDelivery ? 'DELIVERY DETAILS' : 'COLLECTION DETAILS'), align: 'center', bold: true, size: 2 });
    if (name) segs.push({ text: `Customer: ${name}` });
    if (tel) segs.push({ text: `Tel: ${tel}` });
    if (isDelivery) {
      for (const line of wrap(order.deliveryAddress, WIDTH, 'To: ')) segs.push({ text: line });
      const label = order.addressLabel || order.customer?.addressLabel;
      // Legacy profiles sometimes store the whole address as the label.
      // Don't print the same text twice on a 32-character slip.
      if (label && String(label).trim().toLowerCase() !== String(order.deliveryAddress || '').trim().toLowerCase()) {
        segs.push({ text: `Label: ${label}` });
      }
      const distance = distanceLabel(order);
      if (distance) segs.push({ text: distance });
      const fee = deliveryFeeLabel(order);
      if (fee) segs.push({ text: fee });
    }
    if (order.notes) {
      segs.push({ text: 'NOTE:', bold: true, size: 2 });
      for (const line of wrap(order.notes)) segs.push({ text: line, bold: true });
    }
    segs.push(rule);
  }

  segs.push({ text: padCentre('ITEMS'), align: 'center', bold: true });
  for (const item of order.items || []) {
    let head = `${item.quantity}x ${item.itemName || 'Item'}${item.sizeLabel ? ` (${item.sizeLabel})` : ''}`;
    if (Number(item.total) === 0 && Number(item.unitPrice) === 0 && !/^FREE\b/i.test(head)) head = `FREE \u2014 ${head}`;
    const lines = wrap(head);
    lines.forEach((line) => segs.push({ text: line, bold: true }));
    if (item.extras) {
      try {
        for (const extra of JSON.parse(item.extras)) {
          const label = extraLabel(extra);
          if (label) segs.push({ text: `   + ${label}`, bold: extra && extra.free === true });
          if (extra && Array.isArray(extra.extras)) {
            for (const nested of extra.extras) {
              const nestedLabel = extraLabel(nested);
              if (nestedLabel) segs.push({ text: `      - ${nestedLabel}` });
            }
          }
        }
      } catch { /* ignore */ }
    }
    segs.push({ text: `     = ${money(item.total)}` });
    segs.push({ text: '' });
  }
  segs.push(rule);
  if (order.discountLabel) {
    for (const line of wrap(`Promotion: ${order.discountLabel}`)) segs.push({ text: line });
  }
  if (order.discountAmount > 0) {
    segs.push({ text: `Subtotal: ${money(order.total)}` });
    segs.push({ text: `Discount: -${money(order.discountAmount)}` });
  }
  if (order.tipAmount > 0) segs.push({ text: `Tip: ${money(order.tipAmount)}` });
  const totalAmount = order.grandTotal ?? order.total;
  const paidOnline = order.paymentStatus === 'paid' && (order.paymentMethod === 'paygate' || order.paymentMethod === 'payfast');
  if (paidOnline) {
    segs.push({ text: `TOTAL AMOUNT  ${money(totalAmount)}`, align: 'center', bold: true, size: 2 });
    segs.push({ text: `Paid online  ${money(totalAmount)}`, align: 'center' });
    segs.push({ text: 'No balance due', align: 'center' });
  } else {
    const payable = order.paymentStatus === 'paid' ? 0 : totalAmount;
    segs.push({ text: `TOTAL PAYABLE  ${money(payable)}`, align: 'center', bold: true, size: 2 });
    if (order.paymentStatus === 'paid') segs.push({ text: 'Paid online - no balance due', align: 'center' });
  }
  // VAT breakdown (prices are VAT-inclusive, 15% VAT)
  const totalCents = Math.round(Number(totalAmount || 0) * 100);
  const exclCents = Math.round(totalCents / 1.15);
  const vatCents = totalCents - exclCents;
  segs.push({ text: `Total Excl VAT  ${money(exclCents / 100)}` });
  segs.push({ text: `VAT Incl.  ${money(vatCents / 100)}` });
  segs.push({ text: '', align: 'center' });
  segs.push({ text: 'Thank you for your order', align: 'center' });
  segs.push({ text: '', align: 'center' });
  return segs;
}

export function segsToText(segments) {
  return segments
    .map((s) => (s.align === 'center' ? padCentre(s.text) : s.text))
    .join('\n');
}
