const tr = require('./tr.json');
const catalogs = { tr };
module.exports = {
  catalogs,
  // channel: 'sms' | 'voice' — girdinin o kanala özel metni varsa o, yoksa `text`.
  t: (code, lang = 'tr', vars = {}, { channel } = {}) => {
    const tpl = (catalogs[lang] || tr)[code];
    if (!tpl) throw new Error(`Mesaj kataloğunda yok: ${code}`);
    const text = (channel === 'sms' || channel === 'voice' ? tpl[channel] : undefined) ?? tpl.text;
    return text.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? `{${k}}`));
  },
};
