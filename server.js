const express = require('express');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname)));

const ASPSMS_USERKEY = '9E32D2DK3JNF';
const ASPSMS_API_PASSWORD = '12UTLMLw3g2E8CcSASSFxmNI';

// Für die automatischen Erinnerungs-SMS (24h vor dem Termin)
const SUPABASE_URL = 'https://gjnlctvhpneforvccqnx.supabase.co';
const SUPABASE_KEY = 'sb_publishable_-RyuhfWXQvQ7jC8e0WswMg_qZw_CIau';
const REMINDER_KEY = process.env.REMINDER_KEY || 'b29bbea88a26aac3080decb7';
const STUDIO_ADDRESS = 'Poststr. 2, 9000 St. Gallen';

async function sendAspsms(to, message) {
  const aspsmsRes = await fetch('https://json.aspsms.com/sendSimpleTextSMS', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      UserName: ASPSMS_USERKEY,
      Password: ASPSMS_API_PASSWORD,
      Originator: 'BeautyRoom',
      Recipients: [to],
      MessageText: message
    })
  });
  const data = await aspsmsRes.json();
  console.log('ASPSMS Antwort für', to, ':', data);
  return data;
}

app.post('/api/send-sms', async (req, res) => {
  try {
    const { to, message } = req.body || {};

    if (!to || !message) {
      return res.status(400).json({ error: 'Felder "to" und "message" sind erforderlich.' });
    }

    if (!/^\+[1-9]\d{6,14}$/.test(to)) {
      return res.status(400).json({ error: 'Ungültiges Telefonnummer-Format (erwartet z.B. +41791234567).' });
    }

    const data = await sendAspsms(to, message);

    if (data.StatusCode !== '1') {
      return res.status(502).json({ error: 'SMS-Versand fehlgeschlagen.', details: data.StatusInfo || null });
    }

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error('send-sms Fehler:', err);
    return res.status(500).json({ error: 'Unerwarteter Serverfehler.' });
  }
});

// Wird alle ~10 Minuten von einem Cron-Dienst aufgerufen.
// Schickt allen Kundinnen, deren Termin in 23-24 Stunden beginnt, eine Erinnerungs-SMS (nur einmal pro Termin).
// Gilt für Online- und manuelle Buchungen, aber nur wenn sie mindestens 24h im Voraus gebucht wurden.
app.get('/api/send-reminders', async (req, res) => {
  if (req.query.key !== REMINDER_KEY) return res.status(403).json({ error: 'Forbidden' });
  const sb = {
    apikey: SUPABASE_KEY,
    Authorization: 'Bearer ' + SUPABASE_KEY,
    'Content-Type': 'application/json'
  };
  try {
    const now = Date.now();
    const from = new Date(now + 23 * 3600 * 1000).toISOString();
    const to = new Date(now + 24 * 3600 * 1000).toISOString();
    const url = SUPABASE_URL + '/rest/v1/bookings?select=id,start_at,created_at,customers(first_name,phone)'
      + '&status=eq.confirmed&reminder_sent_at=is.null'
      + '&start_at=gt.' + encodeURIComponent(from) + '&start_at=lte.' + encodeURIComponent(to);
    const r = await fetch(url, { headers: sb });
    if (!r.ok) {
      const t = await r.text();
      console.error('Erinnerungen: Supabase Fehler', r.status, t);
      return res.status(500).json({ error: 'Supabase Fehler', details: t });
    }
    const list = await r.json();
    let sent = 0, skipped = 0, failed = 0;
    for (const b of list) {
      // Spontane Buchungen (weniger als 24h Vorlaufzeit) bekommen keine Erinnerung
      const vorlauf = new Date(b.start_at) - new Date(b.created_at);
      if (!b.created_at || vorlauf < 24 * 3600 * 1000 - 60000) { skipped++; continue; }
      const phone = ((b.customers && b.customers.phone) || '').replace(/\s+/g, '');
      if (!/^\+[1-9]\d{6,14}$/.test(phone)) { skipped++; continue; }
      // Termin zuerst "reservieren", damit nie doppelt gesendet wird
      const claim = await fetch(SUPABASE_URL + '/rest/v1/bookings?id=eq.' + b.id + '&reminder_sent_at=is.null', {
        method: 'PATCH',
        headers: { ...sb, Prefer: 'return=representation' },
        body: JSON.stringify({ reminder_sent_at: new Date().toISOString() })
      });
      const claimed = claim.ok ? await claim.json() : [];
      if (!claimed.length) { skipped++; continue; }
      const d = new Date(b.start_at);
      const datum = d.toLocaleDateString('de-CH', { timeZone: 'Europe/Zurich', day: '2-digit', month: '2-digit', year: 'numeric' });
      const zeit = d.toLocaleTimeString('de-CH', { timeZone: 'Europe/Zurich', hour: '2-digit', minute: '2-digit' });
      const name = (b.customers && b.customers.first_name) || '';
      const msg = 'Hallo ' + name + ', wir erinnern dich an deinen Termin am ' + datum + ' um ' + zeit + ' bei THE BEAUTY ROOM BY K. Adresse: ' + STUDIO_ADDRESS;
      let ok = false;
      try { const data = await sendAspsms(phone, msg); ok = data.StatusCode === '1'; } catch (e) { console.error('Erinnerung SMS Fehler', e); }
      if (ok) sent++;
      else {
        failed++;
        // Fehlgeschlagen: wieder freigeben, damit der nächste Aufruf es nochmal versucht
        await fetch(SUPABASE_URL + '/rest/v1/bookings?id=eq.' + b.id, { method: 'PATCH', headers: sb, body: JSON.stringify({ reminder_sent_at: null }) });
      }
    }
    console.log('Erinnerungen: gesendet', sent, 'übersprungen', skipped, 'fehlgeschlagen', failed);
    return res.json({ checked: list.length, sent, skipped, failed });
  } catch (err) {
    console.error('send-reminders Fehler:', err);
    return res.status(500).json({ error: 'Unerwarteter Serverfehler.' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log('Server läuft auf Port ' + PORT);
});
