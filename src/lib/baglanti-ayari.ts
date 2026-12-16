/** Kullanıcıya doğrudan gösterilebilen bağlantı ayarı uyarıları. */
export class BaglantiAyariHatasi extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}
