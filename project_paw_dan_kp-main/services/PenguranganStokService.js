const PAPER_TYPE_TERMS = {
  hvs_70: [['hvs', '70']],
  hvs_80: [['hvs', '80']],
  art_paper: [['art', 'paper'], ['artpaper']],
  glossy: [['glossy']],
};

const PAPER_SIZE_TERMS = {
  a4: [['a', '4']],
  a3: [['a', '3']],
  f4: [['f', '4'], ['folio']],
};

const BINDING_TERMS = {
  staples: [['staples'], ['staple']],
  spiral: [['spiral']],
  soft_cover: [['soft', 'cover'], ['sampul', 'jilid']],
};

const LAMINATION_TERMS = {
  glossy: [['glossy']],
  doff: [['doff'], ['matte']],
};

const PAPER_SERVICES = new Set(['print', 'fotokopi']);

function nameTokens(value) {
  const normalized = String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return new Set(normalized.match(/[a-z]+|\d+/g) || []);
}

function hasTermGroup(tokens, groups) {
  return groups.some((group) => group.every((term) => tokens.has(term)));
}

function resolveItem(items, label, predicate, warnings) {
  const matches = items.filter((item) => item.kategori === 'bahan_cetak' && predicate(nameTokens(item.nama)));
  if (matches.length !== 1) {
    warnings.push(`${label}: ${matches.length ? 'nama stok cocok dengan beberapa barang' : 'barang tidak ditemukan'}; stok tidak dikurangi.`);
    return null;
  }
  return matches[0];
}

function addUsage(usages, item, quantity) {
  const key = String(item._id);
  const existing = usages.get(key);
  if (existing) {
    existing.jumlah += quantity;
  } else {
    usages.set(key, {
      inventaris_id: item._id,
      nama: item.nama,
      satuan: item.satuan,
      jumlah: quantity,
    });
  }
}

function calculateStockUsage(order, items, services = []) {
  const usages = new Map();
  const warnings = [];
  const lines = Array.isArray(order.rincian_layanan) ? order.rincian_layanan : [];

  if (lines.length === 0) {
    warnings.push('Rincian layanan pesanan lama tidak tersedia; stok tidak dikurangi.');
    return { pengurangan: [], peringatan: warnings };
  }

  for (const line of lines) {
    const specs = line.spesifikasi || order.spesifikasi || {};
    const copies = Number(line.jumlah_rangkap || 1);
    const pages = Number(line.jumlah_halaman || line.jumlah || 0);
    const service = services.find((item) => item.kode === line.kode_layanan);
    const usesPaper = PAPER_SERVICES.has(line.kode_layanan)
      || (line.kode_layanan !== 'scan' && service?.satuan === 'halaman');

    if (usesPaper) {
      const typeTerms = PAPER_TYPE_TERMS[specs.jenis_kertas];
      const sizeTerms = PAPER_SIZE_TERMS[specs.ukuran_kertas];
      const duplex = specs.sisi_cetak === 'bolak_balik';
      const paperCount = (duplex ? Math.ceil(pages / 2) : pages) * copies;
      const label = `Kertas ${specs.jenis_kertas || 'tidak diketahui'} ${specs.ukuran_kertas || 'tanpa ukuran'} (${paperCount} lembar)`;

      if (!Number.isSafeInteger(paperCount) || paperCount < 1) {
        warnings.push(`${label}: jumlah pemakaian tidak valid; stok tidak dikurangi.`);
      } else if (!typeTerms || !sizeTerms) {
        warnings.push(`${label}: spesifikasi tidak dikenali; stok tidak dikurangi.`);
      } else {
        const paper = resolveItem(items, label, (tokens) => (
          hasTermGroup(tokens, typeTerms)
          && hasTermGroup(tokens, sizeTerms)
          && (specs.jenis_kertas !== 'glossy'
            || ['kertas', 'paper', 'photo', 'foto'].some((term) => tokens.has(term)))
        ), warnings);

        if (paper) {
          const unit = String(paper.satuan || '').trim().toLowerCase();
          if (!['lembar', 'sheet', 'sheets'].includes(unit)) {
            warnings.push(`${label}: satuan barang "${paper.satuan}" bukan lembar; stok tidak dikurangi.`);
          } else {
            addUsage(usages, paper, paperCount);
          }
        }
      }
    }

    const binding = specs.jilid;
    if (binding && binding !== 'tanpa') {
      const terms = BINDING_TERMS[binding];
      const label = `Bahan jilid ${binding} (${copies} unit)`;
      if (!terms) {
        warnings.push(`${label}: pilihan tidak dikenali; stok tidak dikurangi.`);
      } else {
        const item = resolveItem(items, label, (tokens) => hasTermGroup(tokens, terms), warnings);
        if (item) addUsage(usages, item, copies);
      }
    }

    const lamination = specs.laminasi_cover;
    if (lamination && lamination !== 'tanpa') {
      const terms = LAMINATION_TERMS[lamination];
      const sizeTerms = PAPER_SIZE_TERMS[specs.ukuran_kertas];
      const label = `Bahan laminasi ${lamination} (${copies} unit)`;
      if (!terms || !sizeTerms) {
        warnings.push(`${label}: pilihan atau ukuran tidak dikenali; stok tidak dikurangi.`);
      } else {
        const item = resolveItem(items, label, (tokens) => (
          hasTermGroup(tokens, terms)
          && hasTermGroup(tokens, sizeTerms)
          && ['laminasi', 'lamination', 'laminate'].some((term) => tokens.has(term))
        ), warnings);
        if (item) addUsage(usages, item, copies);
      }
    }
  }

  return {
    pengurangan: Array.from(usages.values()),
    peringatan: Array.from(new Set(warnings)),
  };
}

module.exports = { calculateStockUsage };
