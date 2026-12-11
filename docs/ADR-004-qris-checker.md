# ADR-004 · QRIS merchant-presented parsing

The public checker decodes QR images in the browser with ZXing WASM. The API receives only the selected decoded text and parses it again. The shared implementation is pinned in `contracts/qris-v1.ts`. The API never follows a URL embedded in a code or performs a payment.

## Supported mapping

Recognize the national GUI `ID.CO.QRIS.WWW` in merchant account information. Accept an NMID only in root tag `51`, subtag `02`, with the expected `ID` prefix and 13 digits. Use a scoped keyed digest of that identifier, so static and dynamic codes for the same NMID can match the same record. Treat conflicting NMIDs as ambiguous. Recognizable QRIS without a supported identifier returns an insufficient identifier status. Country and currency alone are insufficient to identify QRIS.

Verify format, initiation method, lengths and duplicate fields in root and parsed templates, the final CRC tag, and required domestic fields before lookup. TLV lengths count Unicode code points and CRC uses UTF-8 bytes. The maximum input is 1,024 UTF-8 bytes. Names, cities, transaction amounts and raw codes never leave the parser as public response fields.

Provider MPAN, scoped MID, payload fingerprint, cross-border variants and per-provider production certification remain outside the supported mapping. Validate official/provider fixtures and camera behavior on real iOS and Android before beta. Current tests use synthetic MPM fixtures and the independent CRC check vector `123456789 → 29B1`.

## References

- [EMVCo merchant-presented mode specification](https://www.emvco.com/documents-search/?post_id=12643&type=specifications)
- [Bank Indonesia QRIS education material](https://www.bi.go.id/id/edukasi/Documents/Bahan-Sosialisasi-QRIS.pdf)
- [ZXing WASM reader](https://github.com/Sec-ant/zxing-wasm)
