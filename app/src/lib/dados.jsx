import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { supabase, mensagemDeErro } from './supabase.js';

const Contexto = createContext(null);
export const useDados = () => useContext(Contexto);

// Cada tabela que a tela usa e como carregá-la. As regras do banco (RLS) já
// limitam o que cada perfil enxerga: o cliente recebe só o que é do seu local.
const CONSULTAS = {
  locais: () => supabase.from('locais').select('*, cliente:perfis(nome, telefone)').order('nome'),
  galoes: () => supabase.from('galoes').select('*').order('codigo'),
  dispositivos: () => supabase.from('dispositivos').select('id, codigo, galao_id, ultimo_contato_em, criado_em').order('codigo'),
  pedidos: () => supabase.from('solicitacoes').select('*').order('criado_em', { ascending: false }).limit(300),
  alertas: () => supabase.from('alertas').select('*').order('criado_em', { ascending: false }).limit(200),
  reciclagens: () => supabase.from('reciclagens').select('*').order('criado_em', { ascending: false }).limit(300),
  mensagens: () => supabase.from('mensagens').select('*').order('criado_em', { ascending: false }).limit(100),
  configuracoes: () => supabase.from('configuracoes').select('*').single(),
};

// Tabela do banco → chave do estado onde a linha recebida pelo tempo real é aplicada.
const DESTINO = { galoes: 'galoes', solicitacoes: 'pedidos', alertas: 'alertas', mensagens: 'mensagens' };

// Aplica uma mudança (INSERT/UPDATE/DELETE) a uma lista, sem recarregar a tabela.
function aplicar(lista, { eventType, new: novo, old }) {
  if (eventType === 'DELETE') return lista.filter(x => x.id !== old.id);
  const i = lista.findIndex(x => x.id === novo.id);
  if (i < 0) return [novo, ...lista];
  const copia = lista.slice();
  copia[i] = { ...copia[i], ...novo };
  return copia;
}

const VAZIO = { locais: [], galoes: [], dispositivos: [], pedidos: [], alertas: [], reciclagens: [], mensagens: [], configuracoes: null };

export function DadosProvider({ sessao, perfil, children }) {
  const [dados, setDados] = useState(VAZIO);
  const [carregado, setCarregado] = useState(false);
  const [erro, setErro] = useState('');
  const pendentes = useRef(new Set());
  const timer = useRef(null);

  const carregar = useCallback(async chaves => {
    const lista = chaves || Object.keys(CONSULTAS);
    const resultados = await Promise.all(lista.map(async k => [k, await CONSULTAS[k]()]));
    const novo = {};
    for (const [k, { data, error }] of resultados) {
      if (error) { setErro(mensagemDeErro(error)); continue; }
      novo[k] = data ?? VAZIO[k];
    }
    setDados(d => ({ ...d, ...novo }));
  }, []);

  // Agrupa avisos de mudança que chegam juntos (uma leitura altera várias tabelas).
  const agendarRecarga = useCallback(chaves => {
    chaves.forEach(k => pendentes.current.add(k));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const ks = [...pendentes.current];
      pendentes.current.clear();
      carregar(ks);
    }, 250);
  }, [carregar]);

  useEffect(() => {
    if (!sessao || !perfil) return;
    let ativo = true;
    carregar().then(() => ativo && setCarregado(true));
    const canal = supabase.channel('coillect-' + sessao.user.id);
    for (const [tabela, chave] of Object.entries(DESTINO)) {
      canal.on('postgres_changes', { event: '*', schema: 'public', table: tabela }, ev => {
        // Leituras mudam só o nível: aplica a linha recebida. Mudanças de situação (troca,
        // entrega, cancelamento) movem galões e sensores e podem tirar linhas da visão do
        // cliente, que o tempo real não avisa: nesses casos, recarrega o que depende delas.
        setDados(d => ({ ...d, [chave]: aplicar(d[chave], ev) }));
        if (tabela === 'solicitacoes' || (tabela === 'galoes' && ev.eventType !== 'UPDATE')) {
          agendarRecarga(['galoes', 'dispositivos', 'reciclagens', 'pedidos']);
        }
      });
    }
    // Cada leitura atualiza o "último contato" do sensor sem recarregar a tabela.
    canal.on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'leituras' }, ev => {
      setDados(d => ({ ...d, dispositivos: d.dispositivos.map(x => (x.id === ev.new.dispositivo_id ? { ...x, ultimo_contato_em: ev.new.criado_em } : x)) }));
    });
    canal.subscribe();
    // Sensores não estão no tempo real: atualiza o "último contato" a cada 30 s.
    const intervalo = setInterval(() => agendarRecarga(['dispositivos']), 30e3);
    return () => { ativo = false; clearInterval(intervalo); supabase.removeChannel(canal); };
  }, [sessao, perfil, carregar, agendarRecarga]);

  const valor = useMemo(() => {
    const porId = lista => Object.fromEntries(lista.map(x => [x.id, x]));
    const galoesPorId = porId(dados.galoes);
    const locaisPorId = porId(dados.locais);
    return {
      ...dados, perfil, sessao, carregado, erro,
      cfg: dados.configuracoes || { limite_atencao: 70, limite_coleta: 90, valor_litro: 2 },
      galao: id => galoesPorId[id],
      local: id => locaisPorId[id],
      sensorDe: galaoId => dados.dispositivos.find(d => d.galao_id === galaoId),
      recarregar: carregar,
    };
  }, [dados, perfil, sessao, carregado, erro, carregar]);

  return <Contexto.Provider value={valor}>{children}</Contexto.Provider>;
}
