# Vietmis XHR/API Map — Deep Discovery
Date: 2026-03-23 10:04 (UTC)
Target: https://clinic.vietmis.vn

---

## Summary

- **Pages visited**: 42
- **Total XHR/fetch calls captured**: 76
- **Unique endpoints**: 5
- **Ajax brute-force results with content**: 6

## Unique API Endpoints Discovered

| Method | Path | Post Body (pattern) | Triggered By | Response Type |
|--------|------|---------------------|--------------|---------------|
| GET | `/Scripts/FM/jquery.form.js` | `` | page-load | application/javascript |
| POST | `/fmgr.axd` | `action=init` | page-load | JSON |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | page-load | HTML |
| POST | `/fmgr.axd` | `action=info` | page-load | JSON |
| GET | `/Pages/Export.aspx` | `` | button: Xuất chi tiết ra Excel | application/vnd.ms-excel; charset=utf-16 |
| POST | `/ajaxh.axd` | `action=exportlog&qtype=67&d1=2026_2_21&d2=2026_3_23&dt=7&fname=L_Code&fval=` | button: Xuất ra Excel | HTML |
| POST | `/ajaxh.axd` | `action=exportlog&qtype=68&d1=2026_2_21&d2=2026_3_23&dt=7&fname=L_Code&fval=` | button: Xuất ra Excel | HTML |
| GET | `/Pages/Download.aspx` | `` | button: Xuất ra Excel | application/vnd.ms-excel; charset=UTF-8 |
| POST | `/ajaxh.axd` | `action=exportlog&qtype=58&d1=2026_3_23&d2=2026_3_23&dt=7&fname=Drug_Name&fval=` | button: Xuất ra Excel | HTML |
| POST | `/ajaxh.axd` | `action=statistic1&d1=2018_1_1&d2=2018_1_1&dt=4` | page-load | HTML |
| POST | `/ajaxh.axd` | `action=statistic2&d1=2018_1_1&d2=2018_1_1&dt=4` | page-load | HTML |
| POST | `/ajaxh.axd` | `action=exportlog&qtype=2&d1=2018_1_1&d2=2018_1_1&dt=4` | button: Xuất ra Excel | HTML |
| POST | `/ajaxh.axd` | `action=statistic54&d1=2018_1_1&d2=2018_1_1&dt=4&a=` | page-load | HTML |
| POST | `/ajaxh.axd` | `action=exportlog&qtype=54&d1=2018_1_1&d2=2018_1_1&dt=4&a=` | button: Xuất ra Excel | HTML |
| POST | `/ajaxh.axd` | `action=statistic56&d1=2018_1_1&d2=2018_1_1&dt=4` | page-load | HTML |
| POST | `/ajaxh.axd` | `action=exportlog&qtype=56&d1=2018_1_1&d2=2018_1_1&dt=4` | button: Xuất ra Excel | HTML |
| POST | `/ajaxh.axd` | `action=activity&t=1` | ajax-probe: /ajaxh.axd | HTML |
| POST | `/ajaxh.axd` | `action=activity&t=2` | ajax-probe: /ajaxh.axd | HTML |
| POST | `/ajaxh.axd` | `action=activity&t=3` | ajax-probe: /ajaxh.axd | HTML |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F` | ajax-probe: /fmgr.axd | HTML |

## Per-Page Details

### Bệnh nhân

#### Danh sách bệnh nhân
URL: `/_a1_1-117_14-patient_2-1.html` | XHR calls: 0 | 124 pages | 20 rows

**Action buttons**: Tìm kiếm, 1, 2, 3, 4, 5, 6, 7, 8, 122, 123, 124, ››

#### Quản lý file
URL: `/_a1_1-117_14-files_2-1.html` | XHR calls: 0

**Action buttons**: Tìm kiếm, ››

#### Giấy giới thiệu
URL: `/_a1_1-117_14-PTrans_2-1.html` | XHR calls: 0

**Action buttons**: Tìm kiếm, ››

#### Hẹn tái khám
URL: `/_a1_1-117_14-cal_2-1.html` | XHR calls: 0 | 5 pages | 20 rows

**Action buttons**: Tìm kiếm, 1, 2, 3, 4, 5, ››

### Lịch hẹn

#### Quản lý lịch hẹn
URL: `/_a1_1-117_14-apm_2-1.html` | XHR calls: 0 | 3 pages | 20 rows

**Action buttons**: Tìm kiếm, 1, 2, 3, ››

#### Lịch hẹn hôm nay
URL: `/_a1_1-117_14-patienttoday_2-1.html` | XHR calls: 0

**Action buttons**: Tìm kiếm, ››

#### Block lịch hẹn
URL: `/_a1_1-117_14-apblock_2-1.html` | XHR calls: 0 | 4 rows

**Action buttons**: Tìm kiếm, ››

#### Nơi phẩu thuật
URL: `/_a1_1-117_14-src1_2-1.html` | XHR calls: 0 | 4 rows

**Action buttons**: Tìm kiếm, ››

#### BS chỉ định
URL: `/_a1_1-117_14-src2_2-1.html` | XHR calls: 0 | 1 rows

**Action buttons**: Tìm kiếm, ››

### Khám bệnh

#### Đơn thuốc
URL: `/_a1_1-117_14-presc_2-1.html` | XHR calls: 12 | 2 pages | 20 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |

**Action buttons**: Tìm kiếm, Xuất ra Excel, 1, 2, ››

#### Phiếu chỉ định CLS
URL: `/_a1_1-117_14-pcd_2-1.html` | XHR calls: 8 | 5 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |

**Action buttons**: Tìm kiếm, ››

#### Phiếu phẫu thuật
URL: `/_a1_1-117_14-ppt_2-1.html` | XHR calls: 8 | 5 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |

**Action buttons**: Tìm kiếm, ››

### Thu Chi

#### Hóa đơn
URL: `/_a1_1-117_14-bills_2-1.html` | XHR calls: 1 | 8 pages | 20 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| GET | `/Pages/Export.aspx` | `` | 200 | application/vnd.ms-excel; char |

**Action buttons**: Tìm kiếm, Xuất ra Excel, Xuất chi tiết ra Excel, 1, 2, 3, 4, 5, 6, 7, 8, ››

#### Phiếu thu
URL: `/_a1_1-117_14-rvoucher_2-1.html` | XHR calls: 14 | 8 pages | 20 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |
| POST | `/ajaxh.axd` | `action=exportlog&qtype=67&d1=2026_2_21&d2=2026_3_23&dt=7&fname=L_Code&fval=` | 200 | text/html; charset=utf-8 |
| GET | `/Pages/Export.aspx` | `` | 200 | text/html; charset=utf-8 |

**Action buttons**: Tìm kiếm, Xuất ra Excel, 1, 2, 3, 4, 5, 6, 7, 8, ››

#### Phiếu chi
URL: `/_a1_1-117_14-pvoucher_2-1.html` | XHR calls: 10 | 7 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |
| POST | `/ajaxh.axd` | `action=exportlog&qtype=68&d1=2026_2_21&d2=2026_3_23&dt=7&fname=L_Code&fval=` | 200 | text/html; charset=utf-8 |
| GET | `/Pages/Export.aspx` | `` | 200 | text/html; charset=utf-8 |

**Action buttons**: Tìm kiếm, Xuất ra Excel, ››

#### Sổ quỹ
URL: `/_a1_1-117_14-ledger_2-1.html` | XHR calls: 0 | 8 pages | 20 rows

**Action buttons**: Tìm kiếm, 1, 2, 3, 4, 5, 6, 7, 8, ››

### Thuốc

#### Thuốc - Vật tư
URL: `/_a1_1-117_14-drugadm_2-1.html` | XHR calls: 1 | 19 pages | 20 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| GET | `/Pages/Download.aspx` | `` | 200 | application/vnd.ms-excel; char |

**Action buttons**: Tìm kiếm, Xuất ra Excel, 1, 2, 3, 4, 5, 6, 7, 8, 17, 18, 19, ››

#### Nhập kho
URL: `/_a1_1-117_14-wi_2-1.html` | XHR calls: 0 | 27 pages | 20 rows

**Action buttons**: Tìm kiếm, 1, 2, 3, 4, 5, 6, 7, 8, 25, 26, 27, ››

#### Tình trạng lô thuốc
URL: `/_a1_1-117_14-dblock_2-1.html` | XHR calls: 2 | 52 pages | 20 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| POST | `/ajaxh.axd` | `action=exportlog&qtype=58&d1=2026_3_23&d2=2026_3_23&dt=7&fname=Drug_Name&fval=` | 200 | text/html; charset=utf-8 |
| GET | `/Pages/Export.aspx` | `` | 200 | application/vnd.ms-excel; char |

**Action buttons**: Tìm kiếm, Xuất ra Excel, 1, 2, 3, 4, 5, 6, 7, 8, 50, 51, 52, ››

### Báo cáo

#### Số liệu thu chi
URL: `/_a1_1-117_14-statistic_6-1_2-1.html` | XHR calls: 1 | 2 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| POST | `/ajaxh.axd` | `action=statistic1&d1=2018_1_1&d2=2018_1_1&dt=4` | 200 | text/html; charset=utf-8 |

**Action buttons**: Xem, Xuất ra Excel

#### Khoản mục thu chi
URL: `/_a1_1-117_14-statistic_6-2_2-1.html` | XHR calls: 3 | 5 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| POST | `/ajaxh.axd` | `action=statistic2&d1=2018_1_1&d2=2018_1_1&dt=4` | 200 | text/html; charset=utf-8 |
| POST | `/ajaxh.axd` | `action=exportlog&qtype=2&d1=2018_1_1&d2=2018_1_1&dt=4` | 200 | text/html; charset=utf-8 |
| GET | `/Pages/Export.aspx` | `` | 200 | application/vnd.ms-excel; char |

**Action buttons**: Xem, Xuất ra Excel

#### Công nợ Khách hàng
URL: `/_a1_1-117_14-congno_2-1.html` | XHR calls: 0 | 2 pages | 20 rows

**Action buttons**: Tìm kiếm, 1, 2, ››

#### Công nợ Nhà cung cấp
URL: `/_a1_1-117_14-congnoncc_2-1.html` | XHR calls: 0

**Action buttons**: Tìm kiếm, ››

#### Thống kê thuốc - vật tư
URL: `/_a1_1-117_14-druglist01_2-1.html` | XHR calls: 0 | 13 pages | 20 rows

**Action buttons**: Tìm kiếm, Xuất ra Excel, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 13, ››

#### Thống kê Dịch vụ
URL: `/_a1_1-117_14-srvlist01_2-1.html` | XHR calls: 0 | 2 pages | 20 rows

**Action buttons**: Tìm kiếm, Xuất ra Excel, 1, 2, ››

#### Thống kê Chỉ định CLS
URL: `/_a1_1-117_14-statistic_6-54_2-1.html` | XHR calls: 3 | 5 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| POST | `/ajaxh.axd` | `action=statistic54&d1=2018_1_1&d2=2018_1_1&dt=4&a=` | 200 | text/html; charset=utf-8 |
| POST | `/ajaxh.axd` | `action=exportlog&qtype=54&d1=2018_1_1&d2=2018_1_1&dt=4&a=` | 200 | text/html; charset=utf-8 |
| GET | `/Pages/Export.aspx` | `` | 200 | application/vnd.ms-excel; char |

**Action buttons**: Xem, Xuất ra Excel

#### Nhập-Xuất-Tồn Thuốc
URL: `/_a1_1-117_14-statistic_6-56_2-1.html` | XHR calls: 3 | 11 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| POST | `/ajaxh.axd` | `action=statistic56&d1=2018_1_1&d2=2018_1_1&dt=4` | 200 | text/html; charset=utf-8 |
| POST | `/ajaxh.axd` | `action=exportlog&qtype=56&d1=2018_1_1&d2=2018_1_1&dt=4` | 200 | text/html; charset=utf-8 |
| GET | `/Pages/Export.aspx` | `` | 200 | application/vnd.ms-excel; char |

**Action buttons**: Xem, Xuất ra Excel

#### Danh sách BN khám
URL: `/_a1_1-117_14-plist01_2-1.html` | XHR calls: 0 | 3 pages | 20 rows

**Action buttons**: Tìm kiếm, Xuất ra Excel, 1, 2, 3, ››

### Cài đặt

#### Cài đặt chung
URL: `/_a1_1-113_14-office_4-1_2-1.html` | XHR calls: 0 | 7 rows

**Action buttons**: Định dạng, Cập nhật, RELOAD SYSTEM

#### Tài khoản đăng nhập
URL: `/_a1_1-117_14-account_2-1.html` | XHR calls: 0 | 9 rows

**Action buttons**: Tìm kiếm, ››

#### Nhóm người dùng
URL: `/_a1_1-117_14-groupadm_2-1.html` | XHR calls: 0 | 7 rows

**Action buttons**: Tìm kiếm, ››

#### Gợi ý mẫu
URL: `/_a1_1-117_14-tips_2-1.html` | XHR calls: 0 | 133 pages | 20 rows

**Action buttons**: Tìm kiếm, 1, 2, 3, 4, 5, 6, 7, 8, 131, 132, 133, ››

#### Đơn thuốc mẫu
URL: `/_a1_1-117_14-presctmp_2-1.html` | XHR calls: 8 | 4 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |
| GET | `/Scripts/FM/jquery.form.js` | `` | 200 | application/javascript |
| POST | `/fmgr.axd` | `action=init` | 200 | application/json; charset=utf- |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` | 200 | text/html; charset=utf-8 |
| POST | `/fmgr.axd` | `action=info` | 200 | application/json; charset=utf- |

**Action buttons**: Tìm kiếm, ››

#### Danh mục
URL: `/_a1_1-117_14-cat_2-1.html` | XHR calls: 0 | 8 pages | 20 rows

**Action buttons**: Tìm kiếm, 1, 2, 3, 4, 5, 6, 7, 8, ››

#### Dịch vụ
URL: `/_a1_1-117_14-serviceadm_2-1.html` | XHR calls: 0 | 19 rows

**Action buttons**: Tìm kiếm, ››

#### Chỉ định CLS
URL: `/_a1_1-117_14-testadm_2-1.html` | XHR calls: 0 | 21 pages | 20 rows

**Action buttons**: Tìm kiếm, 1, 2, 3, 4, 5, 6, 7, 8, 19, 20, 21, ››

#### Dịch vụ trong Đ.thuốc
URL: `/_a1_1-117_14-xutri_2-1.html` | XHR calls: 1 | 2 pages | 20 rows

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| GET | `/Pages/Download.aspx` | `` | 200 | text/html; charset=utf-8 |

**Action buttons**: Tìm kiếm, Xuất ra Excel, 1, 2, ››

#### Thuốc - Vật tư (off)
URL: `/_a1_1-117_14-drugadm0_2-1.html` | XHR calls: 1

| Method | Path | Post Body | Status | Content-Type |
|--------|------|-----------|--------|--------------|
| GET | `/Pages/Download.aspx` | `` | 200 | text/html; charset=utf-8 |

**Action buttons**: Tìm kiếm, Xuất ra Excel, ››

#### Khoản mục Phiếu thu
URL: `/_a1_1-117_14-cateb3_2-1.html` | XHR calls: 0 | 4 rows

**Action buttons**: Tìm kiếm, ››

#### Khoản mục Phiếu chi
URL: `/_a1_1-117_14-cateb5_2-1.html` | XHR calls: 0 | 5 rows

**Action buttons**: Tìm kiếm, ››

#### Tài khoản tiền
URL: `/_a1_1-117_14-cateb4_2-1.html` | XHR calls: 0 | 2 rows

**Action buttons**: Tìm kiếm, ››

#### Nhà cung cấp
URL: `/_a1_1-117_14-Supplier_2-1.html` | XHR calls: 0 | 3 pages | 20 rows

**Action buttons**: Tìm kiếm, 1, 2, 3, ››

## Ajax Brute-Force Results

Only showing actions that returned content (status 200, body > 10 chars).

| Endpoint | Action | Content-Type | Preview |
|----------|--------|--------------|---------|
| `/ajaxh.axd` | `action=activity&t=1` | text/html; charset=utf-8 | <ul><li class="item"><div class="t"><div class="code">DT260323002</div><div class="name">NGUYỄN THỊ TUYẾT (#BN2402220... |
| `/ajaxh.axd` | `action=activity&t=2` | text/html; charset=utf-8 | <ul><li class="item"><div class="t"><div class="code">XN990000001</div><div class="name">Nguyễn Văn An (#BN990000002... |
| `/ajaxh.axd` | `action=activity&t=3` | text/html; charset=utf-8 | <ul><li class="item"><div class="t"><div class="code">HD260323002</div><div class="name">NGUYỄN THỊ TUYẾT (#BN2402220... |
| `/fmgr.axd` | `action=init` | application/json; charset | {"cookieDir":"__tv_ck_fmgr_84","rootUploadUrl":"/images/upload","flvHasLicensed":false,"picture_ext":"*.jpg;*.jpeg;*.png... |
| `/fmgr.axd` | `action=info` | application/json; charset | {"allowText":"500 MB","currentText":"1.03 MB","percentText":"0.21"}... |
| `/fmgr.axd` | `action=dirfile&dir=%2F` | text/html; charset=utf-8 |  <tr class='item tr_0'> 										<td><input type='checkbox' name='row' value='1'/></td> 										<td class='file_ico... |

### Response Previews

**`/ajaxh.axd` — `action=activity&t=1`**:
```
<ul><li class="item"><div class="t"><div class="code">DT260323002</div><div class="name">NGUYỄN THỊ TUYẾT (#BN240222001)<div>- Viêm tụ dịch mặt ngoài gối P / Thoái hoá khớp gối hai bên T > P</div></div></div><div class="f"><div class="date"> 13:45</div><div class="view"><div onclick="__view_(this)" data-t="presc" data-v="DT260323002" data-lbl="Đơn thuốc: DT260323002">Chi tiết</div></div><div class="status">Bs. Nguyễn Văn B</div></div></li><li class="item"><div class="t"><div class
```

**`/ajaxh.axd` — `action=activity&t=2`**:
```
<ul><li class="item"><div class="t"><div class="code">XN990000001</div><div class="name">Nguyễn Văn An (#BN990000002)<div>- Chấn thương bàn chân trái</div></div></div><div class="f"><div class="date">10/2/2023 16:26</div><div class="view"><div onclick="__view_(this)" data-t="pcd" data-v="XN990000001" data-lbl="Phiếu chỉ định CLS: XN990000001">Chi tiết</div></div><div class="status">Bs. Nguyễn Văn B</div></div></li></ul>
```

**`/ajaxh.axd` — `action=activity&t=3`**:
```
<ul><li class="item"><div class="t"><div class="code">HD260323002</div><div class="name">NGUYỄN THỊ TUYẾT (#BN240222001)</div></div><div class="f"><div class="date"> 13:58</div><div class="view"><div onclick="__view_(this)" data-t="bills" data-v="HD260323002" data-lbl="Hóa đơn: HD260323002">Chi tiết</div></div><div class="status">660,000</div></div></li><li class="item"><div class="t"><div class="code">HD260323001</div><div class="name">LÊ THỊ BIẾT (#BN250224001)</div></div><div class="f"><
```

**`/fmgr.axd` — `action=init`**:
```
{"cookieDir":"__tv_ck_fmgr_84","rootUploadUrl":"/images/upload","flvHasLicensed":false,"picture_ext":"*.jpg;*.jpeg;*.png;*.gif;*.bmp;*.ico;*.icon","audio_ext":"*.mp3;*.wma;*.wav;*.aac;*.ac3","video_ext":"*.rm;*.flv;*.mp4;*.wmv;*.mpeg;*.mpeg4;*.mpg;*.avi;*.asf;*.mov;*.h264;*.asf;*.asx;*.webm;*.ogg;*.ogv;*.m4v","other_ext":"*.pdf;*.txt;*.zip;*.7z;*.rar;*.doc;*.docx;*.xls;*.xlsx;*.ppt;*.pptx;*.htm;*.html;*.xml;*.psd;*.swf;*.exe","enableVideoConverter":false}
```

**`/fmgr.axd` — `action=info`**:
```
{"allowText":"500 MB","currentText":"1.03 MB","percentText":"0.21"}
```

**`/fmgr.axd` — `action=dirfile&dir=%2F`**:
```
 <tr class='item tr_0'>
										<td><input type='checkbox' name='row' value='1'/></td>
										<td class='file_icon'><div class='dir_icon'></div></td>
										<td class='c_title'>
											<a href='#' class='title' onclick='return __FMgr.view_dir(this)'>0</a>
<div class='list_link_c'><a href='#' class='list_link' onclick='return __FMgr.rename_dir(this)'></a>&nbsp;|&nbsp;<a href='#' class='list_link red' onclick='return __FMgr.delete_dir(this)'>Xóa</a></div>
										</td>
							
```

## Endpoint Reachability

**Reachable** (non-404): `/ajaxh.axd`, `/fmgr.axd`
