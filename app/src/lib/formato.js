export const MIN = 60e3, H = 3600e3, D = 86400e3;

export const ms = t => (t ? new Date(t).getTime() : null);
export const r1 = n => Math.round(n * 10) / 10;
export const f1 = n => Number(n).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
export const f0 = n => Math.round(n).toLocaleString('pt-BR');
export const brl = n => Number(n).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
export const plural = (n, um, varios) => `${n} ${n === 1 ? um : varios}`;

// Aceita "46,5" ou "46.5"; com vírgula, pontos são separadores de milhar.
export const numBR = t => {
  t = String(t).trim();
  return Number(t.includes(',') ? t.replace(/\./g, '').replace(',', '.') : t);
};

export function rel(t) {
  const s = Math.max(0, Math.round((Date.now() - ms(t)) / 1000));
  if (s < 5) return 'agora';
  if (s < 60) return `há ${s} s`;
  if (s < 3600) return `há ${Math.round(s / 60)} min`;
  if (s < 86400) return `há ${Math.round(s / 3600)} h`;
  const d = Math.round(s / 86400);
  return `há ${d} dia${d > 1 ? 's' : ''}`;
}

const SEMANA = ['dom.', 'seg.', 'ter.', 'qua.', 'qui.', 'sex.', 'sáb.'];
const dois = n => String(n).padStart(2, '0');
export { dois };
export const data = t => new Date(t).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' });
export const diaMes = t => { const d = new Date(t); return `${SEMANA[d.getDay()]} ${dois(d.getDate())}/${dois(d.getMonth() + 1)}`; };
export const diaHora = t => { const d = new Date(t); return `${diaMes(t)} às ${dois(d.getHours())}:${dois(d.getMinutes())}`; };

export const TIPOS_LOCAL = { condominio: 'Condomínio', restaurante: 'Restaurante', lanchonete: 'Lanchonete', outro: 'Outro' };

export const endereco = l => [
  [l.logradouro, l.numero].filter(Boolean).join(', '),
  [l.bairro, `${l.cidade}/${l.uf}`].filter(Boolean).join(', '),
].filter(Boolean).join(' — ');

export const soDigitos = t => String(t || '').replace(/\D/g, '');
export const linkTelefone = t => `tel:+55${soDigitos(t)}`;
export const linkMapa = l => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(endereco(l))}`;
