// XML das notas marcadas. Uma nota sai como .xml; várias vão num .zip, porque XML
// não se junta como PDF — cada nota é um documento fiscal próprio.
//
// O eGestor só entrega XML de nota autorizada ou cancelada.

import zlib from 'node:zlib';
import { egBinario, erro } from './_egestor.js';
import { exigir } from './_sessao.js';

// mesmos limites do DANFE: 30 chamadas cabem nos 60/min do eGestor
const MAX = 30;
const POR_VEZ = 6;

export const config = { maxDuration: 60 };

async function baixarTodos(notas) {
  const xmls = [];
  for (let i = 0; i < notas.length; i += POR_VEZ) {
    const bloco = notas.slice(i, i + POR_VEZ);
    const vindos = await Promise.all(
      bloco.map(async (n) => {
        let bytes;
        try {
          bytes = await egBinario(`/nfe/${n.codigo}/xml`);
        } catch (e) {
          // com várias marcadas, ela precisa saber QUAL nota falhou
          throw erro(e.status || 502, `Nota ${n.numero || n.codigo}: ${e.message}`);
        }
        // melhor recusar do que entregar uma página de erro com nome de .xml
        if (!bytes.toString('utf8', 0, 200).replace(/^\uFEFF/, '').trimStart().startsWith('<')) {
          throw erro(502, `Nota ${n.numero || n.codigo}: o eGestor não devolveu um XML.`);
        }
        return { n, bytes };
      })
    );
    xmls.push(...vindos);
  }
  return xmls;
}

// ---- ZIP mínimo (o Node não traz um pronto; não vale uma dependência) ----
const TABELA_CRC = Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = TABELA_CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function montarZip(arquivos, agora = new Date()) {
  const hora = (agora.getHours() << 11) | (agora.getMinutes() << 5) | (agora.getSeconds() >> 1);
  const data = ((agora.getFullYear() - 1980) << 9) | ((agora.getMonth() + 1) << 5) | agora.getDate();

  const locais = [];
  const central = [];
  let deslocamento = 0;

  for (const { nome, bytes } of arquivos) {
    const nomeBuf = Buffer.from(nome, 'utf8');
    const comprimido = zlib.deflateRawSync(bytes);
    const crc = crc32(bytes);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);       // versão para extrair
    local.writeUInt16LE(0x0800, 6);   // nomes em UTF-8
    local.writeUInt16LE(8, 8);        // deflate
    local.writeUInt16LE(hora, 10);
    local.writeUInt16LE(data, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comprimido.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(nomeBuf.length, 26);
    locais.push(local, nomeBuf, comprimido);

    const item = Buffer.alloc(46);
    item.writeUInt32LE(0x02014b50, 0);
    item.writeUInt16LE(20, 4);
    item.writeUInt16LE(20, 6);
    item.writeUInt16LE(0x0800, 8);
    item.writeUInt16LE(8, 10);
    item.writeUInt16LE(hora, 12);
    item.writeUInt16LE(data, 14);
    item.writeUInt32LE(crc, 16);
    item.writeUInt32LE(comprimido.length, 20);
    item.writeUInt32LE(bytes.length, 24);
    item.writeUInt16LE(nomeBuf.length, 28);
    item.writeUInt32LE(deslocamento, 42);
    central.push(item, nomeBuf);

    deslocamento += local.length + nomeBuf.length + comprimido.length;
  }

  const diretorio = Buffer.concat(central);
  const fim = Buffer.alloc(22);
  fim.writeUInt32LE(0x06054b50, 0);
  fim.writeUInt16LE(arquivos.length, 8);
  fim.writeUInt16LE(arquivos.length, 10);
  fim.writeUInt32LE(diretorio.length, 12);
  fim.writeUInt32LE(deslocamento, 16);

  return Buffer.concat([...locais, diretorio, fim]);
}

export default async function handler(req, res) {
  if (!exigir(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ erro: 'Método não suportado.' });

  try {
    const corpo = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const pedidas = Array.isArray(corpo.notas) ? corpo.notas : [];

    const notas = pedidas
      .map((n) => ({ codigo: Number(n.codigo), numero: Number(n.numero) || 0 }))
      .filter((n) => n.codigo)
      .sort((a, b) => a.numero - b.numero || a.codigo - b.codigo);

    if (!notas.length) throw erro(400, 'Marque pelo menos uma nota.');
    if (notas.length > MAX) throw erro(400, `Dá para baixar até ${MAX} notas de uma vez. Marque menos e faça em duas levas.`);

    const baixados = await baixarTodos(notas);
    const num = (n) => n.numero || n.codigo;

    if (baixados.length === 1) {
      res.setHeader('Content-Type', 'application/xml');
      res.setHeader('Content-Disposition', `attachment; filename="NFe-${num(notas[0])}.xml"`);
      return res.status(200).send(baixados[0].bytes);
    }

    const usados = new Set();
    const zip = montarZip(baixados.map(({ n, bytes }) => {
      let nome = `NFe-${num(n)}.xml`;
      if (usados.has(nome)) nome = `NFe-${num(n)}-${n.codigo}.xml`;
      usados.add(nome);
      return { nome, bytes };
    }));

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="NFe-${num(notas[0])}-a-${num(notas[notas.length - 1])}-xml.zip"`);
    return res.status(200).send(zip);
  } catch (e) {
    return res.status(e.status || 500).json({ erro: e.message });
  }
}
