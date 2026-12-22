const test = require('node:test');
const assert = require('node:assert/strict');
const Inventaris = require('../models/InventarisModel');
const PesananPrint = require('../models/PesananPrintModel');
const TarifPrint = require('../models/TarifPrintModel');
const pesananAdminController = require('../controllers/PesananAdminController');
const { calculateStockUsage } = require('../services/PenguranganStokService');

const specs = (overrides = {}) => ({
  ukuran_kertas: 'a4',
  warna: 'hitam_putih',
  jenis_kertas: 'hvs_80',
  sisi_cetak: 'satu_sisi',
  jilid: 'tanpa',
  laminasi_cover: 'tanpa',
  ...overrides,
});

test('calculates paper, binding, and lamination usage from names and print options', () => {
  const items = [
    { _id: 'paper-a4-80', nama: 'Kertas HVS A4 80 gsm', kategori: 'bahan_cetak', satuan: 'lembar' },
    { _id: 'paper-f4-70', nama: 'Kertas HVS F4 70 gsm', kategori: 'bahan_cetak', satuan: 'lembar' },
    { _id: 'spiral', nama: 'Kawat spiral jilid', kategori: 'bahan_cetak', satuan: 'buah' },
    { _id: 'laminasi', nama: 'Laminasi glossy A4', kategori: 'bahan_cetak', satuan: 'lembar' },
  ];
  const order = {
    rincian_layanan: [
      {
        kode_layanan: 'print',
        jumlah_halaman: 5,
        jumlah_rangkap: 2,
        spesifikasi: specs({ sisi_cetak: 'bolak_balik', jilid: 'spiral', laminasi_cover: 'glossy' }),
      },
      {
        kode_layanan: 'fotokopi',
        jumlah_halaman: 3,
        jumlah_rangkap: 2,
        spesifikasi: specs({ ukuran_kertas: 'f4', jenis_kertas: 'hvs_70' }),
      },
    ],
  };

  const result = calculateStockUsage(order, items);
  assert.deepEqual(result.pengurangan.map(({ inventaris_id, jumlah }) => [inventaris_id, jumlah]), [
    ['paper-a4-80', 6],
    ['spiral', 2],
    ['laminasi', 2],
    ['paper-f4-70', 6],
  ]);
  assert.deepEqual(result.peringatan, []);
});

test('skips missing or ambiguous stock matches and returns warnings', () => {
  const result = calculateStockUsage({
    rincian_layanan: [{
      kode_layanan: 'print',
      jumlah_halaman: 2,
      jumlah_rangkap: 1,
      spesifikasi: specs(),
    }],
  }, [
    { _id: 'paper-1', nama: 'Kertas HVS A4 80 gsm', kategori: 'bahan_cetak', satuan: 'lembar' },
    { _id: 'paper-2', nama: 'Kertas HVS A4 80 gsm cadangan', kategori: 'bahan_cetak', satuan: 'lembar' },
  ]);

  assert.deepEqual(result.pengurangan, []);
  assert.match(result.peringatan[0], /beberapa barang/);
});

test('deducts paper for custom page-based services but not scan services', () => {
  const items = [
    { _id: 'paper-a4-80', nama: 'Kertas HVS A4 80 gsm', kategori: 'bahan_cetak', satuan: 'lembar' },
  ];
  const order = {
    rincian_layanan: [
      { kode_layanan: 'cetak_foto', jumlah_halaman: 3, jumlah_rangkap: 2, spesifikasi: specs() },
      { kode_layanan: 'scan', jumlah_halaman: 4, jumlah_rangkap: 1, spesifikasi: specs() },
    ],
  };

  const result = calculateStockUsage(order, items, [
    { kode: 'cetak_foto', satuan: 'halaman' },
    { kode: 'scan', satuan: 'halaman' },
  ]);

  assert.deepEqual(result.pengurangan.map(({ inventaris_id, jumlah }) => [inventaris_id, jumlah]), [
    ['paper-a4-80', 6],
  ]);
});

test('deducts once at completion for online and walk-in orders, allowing negative stock', async (t) => {
  const originals = {
    findOrder: PesananPrint.findById,
    claimOrder: PesananPrint.findOneAndUpdate,
    resetOrder: PesananPrint.updateOne,
    getTariff: TarifPrint.getOrCreateDefault,
    findInventory: Inventaris.find,
    updateInventory: Inventaris.updateOne,
  };
  t.after(() => {
    PesananPrint.findById = originals.findOrder;
    PesananPrint.findOneAndUpdate = originals.claimOrder;
    PesananPrint.updateOne = originals.resetOrder;
    TarifPrint.getOrCreateDefault = originals.getTariff;
    Inventaris.find = originals.findInventory;
    Inventaris.updateOne = originals.updateInventory;
  });

  TarifPrint.getOrCreateDefault = async () => ({
    layanan: [{ kode: 'print', satuan: 'halaman' }],
  });
  for (const source of ['online', 'toko']) {
    const item = {
      _id: `paper-${source}`,
      nama: 'Kertas HVS A4 80 gsm',
      kategori: 'bahan_cetak',
      satuan: 'lembar',
      jumlah: 2,
    };
    const order = {
      _id: `order-${source}`,
      status: 'sedang_dikerjakan',
      status_pembayaran: 'lunas',
      sumber_pesanan: source,
      ...(source === 'toko' ? { spesifikasi: specs() } : {}),
      rincian_layanan: [{
        kode_layanan: 'print',
        jumlah_halaman: 3,
        jumlah_rangkap: 2,
        ...(source === 'online' ? { spesifikasi: specs() } : {}),
      }],
      async save() {},
      toObject() {
        return { ...this };
      },
    };

    PesananPrint.findById = async () => order;
    PesananPrint.findOneAndUpdate = async (_filter, update) => {
      Object.assign(order, update.$set);
      return order;
    };
    PesananPrint.updateOne = async () => ({ matchedCount: 1 });
    Inventaris.find = async () => [item];
    Inventaris.updateOne = async (filter, update) => {
      assert.equal(filter._id, item._id);
      item.jumlah += update.$inc.jumlah;
      return { matchedCount: 1 };
    };

    let response;
    await pesananAdminController.updateStatus(
      { params: { id: order._id }, body: { status: 'selesai' } },
      { json(data) { response = data; } },
    );

    assert.equal(response.status, 'selesai');
    assert.equal(response.pengurangan_stok[0].jumlah, 6);
    assert.equal(item.jumlah, -4);
    await assert.rejects(
      pesananAdminController.updateStatus(
        { params: { id: order._id }, body: { status: 'selesai' } },
        { json() {} },
      ),
      (error) => error.status === 409,
    );
    assert.equal(item.jumlah, -4);
  }
});

test('restores stock and releases the completion claim when a later stock update fails', async (t) => {
  const originals = {
    findOrder: PesananPrint.findById,
    claimOrder: PesananPrint.findOneAndUpdate,
    resetOrder: PesananPrint.updateOne,
    getTariff: TarifPrint.getOrCreateDefault,
    findInventory: Inventaris.find,
    updateInventory: Inventaris.updateOne,
  };
  t.after(() => {
    PesananPrint.findById = originals.findOrder;
    PesananPrint.findOneAndUpdate = originals.claimOrder;
    PesananPrint.updateOne = originals.resetOrder;
    TarifPrint.getOrCreateDefault = originals.getTariff;
    Inventaris.find = originals.findInventory;
    Inventaris.updateOne = originals.updateInventory;
  });

  const paper = {
    _id: 'paper-a4-80',
    nama: 'Kertas HVS A4 80 gsm',
    kategori: 'bahan_cetak',
    satuan: 'lembar',
    jumlah: 20,
  };
  const binding = {
    _id: 'spiral',
    nama: 'Kawat spiral',
    kategori: 'bahan_cetak',
    satuan: 'buah',
    jumlah: 10,
  };
  const order = {
    _id: 'order-rollback',
    status: 'sedang_dikerjakan',
    status_pembayaran: 'lunas',
    rincian_layanan: [{
      kode_layanan: 'print',
      jumlah_halaman: 2,
      jumlah_rangkap: 1,
      spesifikasi: specs({ jilid: 'spiral' }),
    }],
    async save() {},
  };

  PesananPrint.findById = async () => order;
  PesananPrint.findOneAndUpdate = async (_filter, update) => {
    Object.assign(order, update.$set);
    return order;
  };
  PesananPrint.updateOne = async (_filter, update) => {
    if (update.$unset) delete order.status_pengurangan_stok;
    if (update.$set) Object.assign(order, update.$set);
    return { matchedCount: 1 };
  };
  TarifPrint.getOrCreateDefault = async () => ({
    layanan: [{ kode: 'print', satuan: 'halaman' }],
  });
  Inventaris.find = async () => [paper, binding];
  Inventaris.updateOne = async (filter, update) => {
    const item = filter._id === paper._id ? paper : binding;
    if (item === binding && update.$inc.jumlah < 0) throw new Error('Simulated inventory write failure');
    item.jumlah += update.$inc.jumlah;
    return { matchedCount: 1 };
  };

  await assert.rejects(
    pesananAdminController.updateStatus(
      { params: { id: order._id }, body: { status: 'selesai' } },
      { json() {} },
    ),
    /Simulated inventory write failure/,
  );

  assert.equal(paper.jumlah, 20);
  assert.equal(order.status, 'sedang_dikerjakan');
  assert.equal(order.status_pengurangan_stok, undefined);
});
