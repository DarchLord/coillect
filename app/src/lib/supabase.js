import { createClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL;
const chave = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;

if (!url || !chave) {
  throw new Error('Defina VITE_SUPABASE_URL e VITE_SUPABASE_PUBLISHABLE_KEY (veja app/.env.example).');
}

export const supabase = createClient(url, chave);

// Chama uma função do banco e devolve os dados; erros viram Error com a mensagem do banco.
export async function rpc(nome, args) {
  const { data, error } = await supabase.rpc(nome, args);
  if (error) throw new Error(mensagemDeErro(error));
  return data;
}

export function mensagemDeErro(error) {
  if (!error) return '';
  const msg = error.message || String(error);
  if (/Failed to fetch|NetworkError/i.test(msg)) return 'Sem conexão. Confira a internet e tente de novo.';
  if (/Invalid login credentials/i.test(msg)) return 'E-mail ou senha incorretos.';
  if (/User already registered/i.test(msg)) return 'Já existe uma conta com esse e-mail. Entre ou crie uma nova senha.';
  if (/Password should be at least/i.test(msg)) return 'A senha precisa ter pelo menos 8 caracteres.';
  if (/rate limit/i.test(msg)) return 'Muitas tentativas seguidas. Aguarde alguns minutos.';
  return msg;
}
