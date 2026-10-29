// Regras de apresentação. As regras de negócio vivem no banco (supabase/migrations).
import { MIN, ms, r1 } from './formato.js';

export const aberto = p => p.status === 'pendente' || p.status === 'agendada';

export const faseDe = (n, cfg) => (n >= cfg.limite_coleta ? 'coleta' : n >= cfg.limite_atencao ? 'atencao' : 'ok');

export const litrosDe = g => r1(g.capacidade_litros * g.nivel_pct / 100);

// Sensor que não envia leitura há mais de 10 minutos.
export const semSinal = d => !!(d && d.ultimo_contato_em && Date.now() - ms(d.ultimo_contato_em) > 10 * MIN);
export const conectado = d => !!(d && d.ultimo_contato_em && !semSinal(d));

export const STATUS = {
  cliente: { pendente: ['Aguardando a equipe', 'neutro'], agendada: ['Agendado', 'agendado'], concluida: ['Concluído', 'ok'], cancelada: ['Cancelado', 'neutro'] },
  empresa: { pendente: ['A agendar', 'neutro'], agendada: ['Agendado', 'agendado'], concluida: ['Concluído', 'ok'], cancelada: ['Cancelado', 'neutro'] },
};

export const FASE_TXT = { ok: 'Nível normal', atencao: 'Atenção', coleta: 'Troca necessária' };
