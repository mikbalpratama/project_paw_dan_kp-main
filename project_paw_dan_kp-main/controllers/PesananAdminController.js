const fs = require('node:fs');
const PesananPrint = require('../models/PesananPrintModel');
const TarifPrint = require('../models/TarifPrintModel');
const Inventaris = require('../models/InventarisModel');
const { errorHttp } = require('../middlewares/errorHandler');
const { calculateStockUsage } = require('../services/PenguranganStokService');
const {
  buatKodePesanan,
  formatPesanan,
  hitungTotal,
  KUNCI_FILE_PATTERN,
  lokasiFileSimpan,
  ambilRincian,
  ambilSpesifikasi,
  WHATSAPP_PATTERN,
} = require('../services/PesananPrintService');

exports.createOffline = async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw errorHttp(400, 'Data pesanan tidak valid');
  }
  if (typeof body.nama_pelanggan !== 'string' || !body.nama_pelanggan.trim()
    || body.nama_pelanggan.trim().length > 100) {
    throw errorHttp(400, 'Nama pelanggan wajib diisi (maksimal 100 karakter)');
  }
  if (body.no_whatsapp && (typeof body.no_whatsapp !== 'string'
    || !WHATSAPP_PATTERN.test(body.no_whatsapp.trim()))) {
    throw errorHttp(400, 'Nomor WhatsApp tidak valid');
  }
  const tarif = await TarifPrint.getOrCreateDefault();
  const rincian_layanan = ambilRincian(body, tarif);
  const spesifikasi = ambilSpesifikasi(body, tarif);
  const total_biaya = hitungTotal(rincian_layanan, spesifikasi, tarif);
  const catatan = body.catatan ?? '';
  if (typeof catatan !== 'string' || catatan.length > 1000) {
    throw errorHttp(400, 'Catatan maksimal 1000 karakter');
  }
  if (typeof body.sudah_dibayar !== 'boolean') {
    throw errorHttp(400, 'Tentukan apakah pembayaran tunai sudah diterima');
  }

  const lunas = body.sudah_dibayar;
  const order = await PesananPrint.create({
    kode_pesanan: await buatKodePesanan(),
    nama_pelanggan: body.nama_pelanggan.trim(),
    no_whatsapp: body.no_whatsapp?.trim() || '',
    rincian_layanan,
    spesifikasi,
    catatan: catatan.trim(),
    total_biaya,
    metode_pembayaran: 'tunai',
    sumber_pesanan: 'toko',
    status_pembayaran: lunas ? 'lunas' : 'belum_dibayar',
    status: 'belum_dikerjakan',
  });
  res.status(201).json(formatPesanan(order));
};

exports.updatePembayaran = async (req, res) => {
  const { keputusan } = req.body;
  if (!['konfirmasi', 'tolak'].includes(keputusan)) {
    throw errorHttp(400, 'Keputusan pembayaran tidak valid');
  }
  const pesanan = await PesananPrint.findById(req.params.id);
  if (!pesanan) throw errorHttp(404, 'Pesanan tidak ditemukan');
  if (keputusan === 'konfirmasi' && pesanan.sumber_pesanan === 'toko'
    && pesanan.metode_pembayaran === 'tunai' && pesanan.status_pembayaran === 'belum_dibayar') {
    pesanan.status_pembayaran = 'lunas';
    await pesanan.save();
    res.json(formatPesanan(pesanan));
    return;
  }
  if (!pesanan.bukti_pembayaran) throw errorHttp(409, 'Pesanan belum memiliki bukti pembayaran');
  if (pesanan.status_pembayaran !== 'menunggu_verifikasi') {
    throw errorHttp(409, 'Tidak ada pembayaran yang menunggu verifikasi');
  }

  pesanan.status_pembayaran = keputusan === 'konfirmasi' ? 'lunas' : 'ditolak';
  await pesanan.save();
  res.json(formatPesanan(pesanan));
};

exports.updateStatus = async (req, res) => {
  const statusDiizinkan = ['sedang_dikerjakan', 'selesai'];
  if (!statusDiizinkan.includes(req.body.status)) {
    throw errorHttp(400, 'Status pesanan tidak valid');
  }
  const pesanan = await PesananPrint.findById(req.params.id);
  if (!pesanan) throw errorHttp(404, 'Pesanan tidak ditemukan');
  if (pesanan.status_pembayaran !== 'lunas') {
    throw errorHttp(409, 'Pembayaran harus dikonfirmasi sebelum pesanan diproses');
  }
  const statusSaatIni = ['diproses', 'sedang_dikerjakan'].includes(pesanan.status) ? 'sedang_dikerjakan'
    : ['diambil', 'selesai'].includes(pesanan.status) ? 'selesai'
      : 'belum_dikerjakan';
  if (req.body.status === 'sedang_dikerjakan') {
    if (statusSaatIni !== 'belum_dikerjakan') {
      throw errorHttp(409, 'Pesanan hanya dapat mulai dikerjakan dari status belum dikerjakan');
    }
    if (pesanan.sumber_pesanan !== 'toko' && !pesanan.bukti_pembayaran) {
      throw errorHttp(409, 'Periksa bukti pembayaran pelanggan sebelum mulai mengerjakan');
    }
  } else if (statusSaatIni !== 'sedang_dikerjakan') {
    throw errorHttp(409, 'Pesanan harus berstatus sedang dikerjakan sebelum ditandai selesai');
  }

  if (req.body.status === 'selesai') {
    if (pesanan.status_pengurangan_stok === 'diproses') {
      throw errorHttp(409, 'Pengurangan stok pesanan ini sedang diproses; periksa stok sebelum mencoba lagi');
    }

    const claimedOrder = await PesananPrint.findOneAndUpdate(
      {
        _id: pesanan._id,
        status: { $in: ['sedang_dikerjakan', 'diproses'] },
        status_pengurangan_stok: { $nin: ['diproses', 'selesai'] },
      },
      { $set: { status_pengurangan_stok: 'diproses' } },
      { new: true },
    );
    if (!claimedOrder) {
      throw errorHttp(409, 'Pengurangan stok pesanan ini sedang diproses atau sudah dilakukan');
    }

    let pengurangan = [];
    let peringatan = [];
    const applied = [];

    try {
      const items = await Inventaris.find({ kategori: 'bahan_cetak' });
      const tariff = await TarifPrint.getOrCreateDefault();
      ({ pengurangan, peringatan } = calculateStockUsage(claimedOrder, items, tariff.layanan));
      for (const item of pengurangan) {
        const result = await Inventaris.updateOne(
          { _id: item.inventaris_id },
          { $inc: { jumlah: -item.jumlah } },
        );
        if (result.matchedCount !== 1) {
          throw errorHttp(409, `Barang stok "${item.nama}" tidak ditemukan saat pengurangan`);
        }
        applied.push(item);
      }

      claimedOrder.status = 'selesai';
      claimedOrder.status_pengurangan_stok = 'selesai';
      await claimedOrder.save();
    } catch (error) {
      const rollbackErrors = [];
      for (const item of applied.reverse()) {
        try {
          const result = await Inventaris.updateOne(
            { _id: item.inventaris_id },
            { $inc: { jumlah: item.jumlah } },
          );
          if (result.matchedCount !== 1) {
            throw new Error(`Barang stok "${item.nama}" tidak ditemukan saat pemulihan`);
          }
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }

      if (rollbackErrors.length === 0) {
        try {
          const reset = await PesananPrint.updateOne(
            {
              _id: pesanan._id,
              status_pengurangan_stok: { $in: ['diproses', 'selesai'] },
            },
            {
              $set: { status: 'sedang_dikerjakan' },
              $unset: { status_pengurangan_stok: 1 },
            },
          );
          if (reset.matchedCount !== 1) {
            throw new Error('Status pesanan tidak dapat dipulihkan setelah pengurangan stok gagal');
          }
        } catch (resetError) {
          rollbackErrors.push(resetError);
        }
      }

      if (rollbackErrors.length) {
        throw new AggregateError([error, ...rollbackErrors], 'Pengurangan stok gagal dan pemulihan otomatis tidak lengkap');
      }
      throw error;
    }

    res.json({
      ...formatPesanan(claimedOrder),
      pengurangan_stok: pengurangan,
      peringatan_stok: peringatan,
    });
    return;
  }

  pesanan.status = req.body.status;
  await pesanan.save();
  res.json(formatPesanan(pesanan));
};

exports.updateDetails = async (req, res) => {
  const { nama_pelanggan, no_whatsapp, catatan } = req.body;
  if (nama_pelanggan !== undefined
    && (typeof nama_pelanggan !== 'string' || !nama_pelanggan.trim() || nama_pelanggan.trim().length > 100)) {
    throw errorHttp(400, 'Nama pelanggan tidak valid');
  }
  if (no_whatsapp !== undefined && no_whatsapp !== ''
    && (typeof no_whatsapp !== 'string' || !WHATSAPP_PATTERN.test(no_whatsapp.trim()))) {
    throw errorHttp(400, 'Nomor WhatsApp tidak valid');
  }
  if (catatan !== undefined && (typeof catatan !== 'string' || catatan.length > 1000)) {
    throw errorHttp(400, 'Catatan maksimal 1000 karakter');
  }
  const pesanan = await PesananPrint.findById(req.params.id);
  if (!pesanan) throw errorHttp(404, 'Pesanan tidak ditemukan');
  if (nama_pelanggan !== undefined) pesanan.nama_pelanggan = nama_pelanggan.trim();
  if (no_whatsapp !== undefined) pesanan.no_whatsapp = no_whatsapp.trim();
  if (catatan !== undefined) pesanan.catatan = catatan.trim();
  await pesanan.save();
  res.json(formatPesanan(pesanan));
};

exports.remove = async (req, res) => {
  const pesanan = await PesananPrint.findByIdAndDelete(req.params.id);
  if (!pesanan) throw errorHttp(404, 'Pesanan tidak ditemukan');
  const berkas = [...pesanan.berkas];
  if (pesanan.bukti_pembayaran) berkas.push(pesanan.bukti_pembayaran);
  await Promise.all(berkas.map((file) => {
    if (!KUNCI_FILE_PATTERN.test(file.kunci_simpan || '')) return Promise.resolve();
    return fs.promises.rm(lokasiFileSimpan(file.kunci_simpan), { force: true });
  }));
  res.status(204).send();
};
