// Coordenadas de um endereço pelo Nominatim (OpenStreetMap), gratuito e sem chave.
// Usado só no cadastro do local (um pedido por cadastro, dentro da política de uso).
// Devolve { latitude, longitude } ou null se o endereço não for encontrado ou o serviço falhar.
export async function coordenadasDe(l) {
  const params = new URLSearchParams({
    street: [l.numero, l.logradouro].filter(Boolean).join(' '),
    city: l.cidade, state: l.uf, country: 'Brasil', format: 'json', limit: '1',
  });
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?${params}`, { signal: AbortSignal.timeout(6000) });
    const [achado] = r.ok ? await r.json() : [];
    return achado ? { latitude: Number(Number(achado.lat).toFixed(6)), longitude: Number(Number(achado.lon).toFixed(6)) } : null;
  } catch {
    return null;
  }
}
