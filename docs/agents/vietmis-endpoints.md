# Vietmis Endpoint Discovery — Probe Results
Date: 2026-03-21 16:35 (UTC)
Target: https://clinic.vietmis.vn

---

## 1. REST Detail Endpoints

| Entity | URL tested | Status | Fields found |
|--------|-----------|--------|--------------|
| Prescription | `/presc/DT990000003` | 200 | - |
| Patient | `/patient/BN990000004` | 200 | 5 fields |
| Invoice | `/bill/HD990000002` | 404 | - |
| Invoice | `/bills/HD990000002` | 200 | 5 fields |

### Patient detail fields (`/patient/BN990000004`)

- Ngày
- Mã đơn thuốc
- Chẩn đoán
- Lời dặn
- Ngày tái khám

### Invoice detail fields (`/bills/HD990000002`)

- Thuốc / VTYT
- Đơn giá
- SL
- Số tiền
- Dịch vụ

## 2. 'Xem' (View) Button Detail URLs

| Page | Detail URL | Status | Fields |
|------|-----------|--------|--------|

## 3. /ajaxh.axd & /fmgr.axd Actions

| Method | URL | Action | Status | Has Content |
|--------|-----|--------|--------|-------------|
| POST | `/ajaxh.axd` | `action=activity&t=1` | 200 | yes |
| POST | `/ajaxh.axd` | `action=activity&t=2` | 200 | yes |
| POST | `/ajaxh.axd` | `action=activity&t=3` | 200 | yes |
| POST | `/ajaxh.axd` | `action=activity&t=4` | 200 | no |
| POST | `/ajaxh.axd` | `action=activity&t=5` | 200 | no |
| POST | `/ajaxh.axd` | `action=search` | 200 | no |
| POST | `/ajaxh.axd` | `action=patients` | 200 | no |
| POST | `/ajaxh.axd` | `action=dashboard` | 200 | no |
| POST | `/ajaxh.axd` | `action=calendar` | 200 | no |
| POST | `/ajaxh.axd` | `action=notification` | 200 | no |
| POST | `/ajaxh.axd` | `action=stat` | 200 | no |
| POST | `/ajaxh.axd` | `action=report` | 200 | no |
| POST | `/fmgr.axd` | `action=init` | 200 | yes |
| POST | `/fmgr.axd` | `action=info` | 200 | yes |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F` | 200 | yes |

### Response previews

**`action=activity&t=1`**:
```
<ul><li class="item"><div class="t"><div class="code">DT990000003</div><div class="name">NGUỴ THỊ LÙNG (#BN990000004)<div>- Thoái hoá CSTL, loãng xương nặng, viêm cổ chân trái</div></div></div><div cl
```

**`action=activity&t=2`**:
```
<ul><li class="item"><div class="t"><div class="code">XN990000001</div><div class="name">Nguyễn Văn An (#BN990000002)<div>- Chấn thương bàn chân trái</div></div></div><div class="f"><div class="da
```

**`action=activity&t=3`**:
```
<ul><li class="item"><div class="t"><div class="code">HD990000002</div><div class="name">NGUỴ THỊ LÙNG (#BN990000004)</div></div><div class="f"><div class="date"> 15:31</div><div class="view"><div onc
```

**`action=init`**:
```
{"cookieDir":"__tv_ck_fmgr_84","rootUploadUrl":"/images/upload","flvHasLicensed":false,"picture_ext":"*.jpg;*.jpeg;*.png;*.gif;*.bmp;*.ico;*.icon","audio_ext":"*.mp3;*.wma;*.wav;*.aac;*.ac3","video_ex
```

**`action=info`**:
```
{"allowText":"500 MB","currentText":"1.03 MB","percentText":"0.21"}
```

**`action=dirfile&dir=%2F`**:
```
 <tr class='item tr_0'>
										<td><input type='checkbox' name='row' value='1'/></td>
										<td class='file_icon'><div class='dir_icon'></div></td>
										<td class='c_title'>
										
```

## 4. Form Fields & Hidden Inputs

### Đơn thuốc

**Hidden inputs:**
| name | value |
|------|-------|
| `__EVENTTARGET` | `` |
| `__EVENTARGUMENT` | `` |
| `__LASTFOCUS` | `` |
| `__VIEWSTATE` | `I6c08fPbx+ZN2kMglNV6cI0JSM5YQdv8/vIR8/HEtpJWmf21uzY2U58Z3LGqMssRJKuv3fk2xU+iICzB6n6LtgOPIcY3huTlzWgP` |
| `__VIEWSTATEGENERATOR` | `CA0B0334` |
| `ucDMDataManager2$List1$hdf_SelectTR` | `` |
| `ucDMDataManager2$List1$hdf_EditID` | `0` |
| `ucDMDataManager2$List1$hdf_DelID` | `` |
| `ucDMDataManager2$List1$hdf_SortName` | `Presc_UpdateDate` |
| `ucDMDataManager2$List1$hdf_SortAsc` | `0` |
| `ucDMDataManager2$List1$hdf_Table` | `presc` |
| `ucDMDataManager2$List1$hdf_Command` | `` |
| `ucDMDataManager2$List1$hdf_IDSel` | `` |
| `ucDMDataManager2$Paging21$hdf_OldPageSize` | `20` |

**Visible inputs:**
| type | name/id | placeholder |
|------|---------|-------------|
| text | `dp_ucDMDataManager2_Search1` |  |
| text | `dp_ucDMDataManager2_Search12` |  |
| checkbox | `cbk_all_ucDMDataManager2_Search1` |  |
| select | `ucDMDataManager2$Search1$ddl_Search` |  |
| select | `ucDMDataManager2$Search1$ddl_Operator` |  |
| text | `ucDMDataManager2$Search1$txt_Search` | Nhập từ cần tìm |
| submit | `ucDMDataManager2$Search1$btn_Search` |  |
| submit | `ucDMDataManager2$Search1$btn_Export` |  |
| submit | `ucDMDataManager2$List1$btn_Command` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| text | `ucDMDataManager2$Paging21$txt_PageIndex` |  |
| submit | `ucDMDataManager2$Paging21$btn_Go` |  |
| select | `ucDMDataManager2$Paging21$ddl_PageSize` |  |

### Danh sách bệnh nhân

**Hidden inputs:**
| name | value |
|------|-------|
| `__EVENTTARGET` | `` |
| `__EVENTARGUMENT` | `` |
| `__LASTFOCUS` | `` |
| `__VIEWSTATE` | `SF2eJ+ap+GzlqFJYy9+vWEefQiVE8nVU9CwLb7WeqDht35kZwn8IY4R46ZYLHKp8B4KV2pxvdpTP/4o+OuS82Yv4Fvvum3JKN0oN` |
| `__VIEWSTATEGENERATOR` | `CA0B0334` |
| `ucDMDataManager2$List1$hdf_SelectTR` | `` |
| `ucDMDataManager2$List1$hdf_EditID` | `0` |
| `ucDMDataManager2$List1$hdf_DelID` | `` |
| `ucDMDataManager2$List1$hdf_SortName` | `Patient_BillsDate` |
| `ucDMDataManager2$List1$hdf_SortAsc` | `0` |
| `ucDMDataManager2$List1$hdf_Table` | `patient` |
| `ucDMDataManager2$List1$hdf_Command` | `` |
| `ucDMDataManager2$List1$hdf_IDSel` | `` |
| `ucDMDataManager2$Paging21$hdf_OldPageSize` | `20` |

**Visible inputs:**
| type | name/id | placeholder |
|------|---------|-------------|
| select | `ddl_filter` |  |
| select | `ucDMDataManager2$Search1$ddl_Search` |  |
| select | `ucDMDataManager2$Search1$ddl_Operator` |  |
| text | `ucDMDataManager2$Search1$txt_Search` | Nhập từ cần tìm |
| submit | `ucDMDataManager2$Search1$btn_Search` |  |
| submit | `ucDMDataManager2$List1$btn_Command` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| text | `ucDMDataManager2$Paging21$txt_PageIndex` |  |
| submit | `ucDMDataManager2$Paging21$btn_Go` |  |
| select | `ucDMDataManager2$Paging21$ddl_PageSize` |  |

### Hẹn tái khám

**Hidden inputs:**
| name | value |
|------|-------|
| `__EVENTTARGET` | `` |
| `__EVENTARGUMENT` | `` |
| `__LASTFOCUS` | `` |
| `__VIEWSTATE` | `Rx+sAbwQxoZnFVTCkNnbG0/W9AhrW/6Kptbw8o4DV/VLsqZcWBeryjmQqQ1bw6B/nyZzxs8fxHkVL2lWuYBp4hZjkdCB5EuB9Tuc` |
| `__VIEWSTATEGENERATOR` | `CA0B0334` |
| `ucDMDataManager2$List1$hdf_SelectTR` | `` |
| `ucDMDataManager2$List1$hdf_EditID` | `0` |
| `ucDMDataManager2$List1$hdf_DelID` | `` |
| `ucDMDataManager2$List1$hdf_SortName` | `Apm_Date` |
| `ucDMDataManager2$List1$hdf_SortAsc` | `1` |
| `ucDMDataManager2$List1$hdf_Table` | `cal` |
| `ucDMDataManager2$List1$hdf_Command` | `` |
| `ucDMDataManager2$List1$hdf_IDSel` | `` |
| `ucDMDataManager2$Paging21$hdf_OldPageSize` | `20` |

**Visible inputs:**
| type | name/id | placeholder |
|------|---------|-------------|
| text | `dp_ucDMDataManager2_Search1` |  |
| text | `dp_ucDMDataManager2_Search12` |  |
| checkbox | `cbk_all_ucDMDataManager2_Search1` |  |
| select | `ddl_filter` |  |
| select | `ucDMDataManager2$Search1$ddl_Search` |  |
| select | `ucDMDataManager2$Search1$ddl_Operator` |  |
| text | `ucDMDataManager2$Search1$txt_Search` | Nhập từ cần tìm |
| submit | `ucDMDataManager2$Search1$btn_Search` |  |
| submit | `ucDMDataManager2$List1$btn_Command` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| text | `ucDMDataManager2$Paging21$txt_PageIndex` |  |
| submit | `ucDMDataManager2$Paging21$btn_Go` |  |
| select | `ucDMDataManager2$Paging21$ddl_PageSize` |  |

### Hóa đơn

**Hidden inputs:**
| name | value |
|------|-------|
| `__EVENTTARGET` | `` |
| `__EVENTARGUMENT` | `` |
| `__LASTFOCUS` | `` |
| `__VIEWSTATE` | `8S8HKpnP7m+hpDRq3AE7XQNUA500EHP6h+AsTn833NocGdURmC66ZHLZaMP7tsSpTiXygnxooryeTGT40/5ToRmE1iPO3KXolJZI` |
| `__VIEWSTATEGENERATOR` | `CA0B0334` |
| `ucDMDataManager2$List1$hdf_SelectTR` | `` |
| `ucDMDataManager2$List1$hdf_EditID` | `0` |
| `ucDMDataManager2$List1$hdf_DelID` | `` |
| `ucDMDataManager2$List1$hdf_SortName` | `Bills_UpdateDate` |
| `ucDMDataManager2$List1$hdf_SortAsc` | `0` |
| `ucDMDataManager2$List1$hdf_Table` | `bills` |
| `ucDMDataManager2$List1$hdf_Command` | `` |
| `ucDMDataManager2$List1$hdf_IDSel` | `` |
| `ucDMDataManager2$Paging21$hdf_OldPageSize` | `20` |

**Visible inputs:**
| type | name/id | placeholder |
|------|---------|-------------|
| text | `dp_ucDMDataManager2_Search1` |  |
| text | `dp_ucDMDataManager2_Search12` |  |
| checkbox | `cbk_all_ucDMDataManager2_Search1` |  |
| select | `ucDMDataManager2$Search1$ddl_Search` |  |
| select | `ucDMDataManager2$Search1$ddl_Operator` |  |
| text | `ucDMDataManager2$Search1$txt_Search` | Nhập từ cần tìm |
| submit | `ucDMDataManager2$Search1$btn_Search` |  |
| button | `dmexp_btn` |  |
| button | `dmexp_btn2` |  |
| submit | `ucDMDataManager2$List1$btn_Command` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| text | `ucDMDataManager2$Paging21$txt_PageIndex` |  |
| submit | `ucDMDataManager2$Paging21$btn_Go` |  |
| select | `ucDMDataManager2$Paging21$ddl_PageSize` |  |

### Quản lý lịch hẹn

**Hidden inputs:**
| name | value |
|------|-------|
| `__EVENTTARGET` | `` |
| `__EVENTARGUMENT` | `` |
| `__LASTFOCUS` | `` |
| `__VIEWSTATE` | `rBY+nD08yCy0Eb+cXjmid3hZNXbKnEqmQr8OrjJ0lFy64Z13D8KZ3Jf+4kC3eJxuGQcBemOhycHiC/+AQw3VMZGC2u5z4n5TQji3` |
| `__VIEWSTATEGENERATOR` | `CA0B0334` |
| `ucDMDataManager2$DM_QuickAddApm1$hdf_Value` | `` |
| `ucDMDataManager2$List1$hdf_SelectTR` | `` |
| `ucDMDataManager2$List1$hdf_EditID` | `0` |
| `ucDMDataManager2$List1$hdf_DelID` | `` |
| `ucDMDataManager2$List1$hdf_SortName` | `Apm_UpdateDate` |
| `ucDMDataManager2$List1$hdf_SortAsc` | `0` |
| `ucDMDataManager2$List1$hdf_Table` | `apm` |
| `ucDMDataManager2$List1$hdf_Command` | `` |
| `ucDMDataManager2$List1$hdf_IDSel` | `` |
| `ucDMDataManager2$Paging21$hdf_OldPageSize` | `20` |

**Visible inputs:**
| type | name/id | placeholder |
|------|---------|-------------|
| text | `dp_ucDMDataManager2_Search1` |  |
| text | `dp_ucDMDataManager2_Search12` |  |
| checkbox | `cbk_all_ucDMDataManager2_Search1` |  |
| select | `ddl_filter` |  |
| select | `ucDMDataManager2$Search1$ddl_Search` |  |
| select | `ucDMDataManager2$Search1$ddl_Operator` |  |
| text | `ucDMDataManager2$Search1$txt_Search` | Nhập từ cần tìm |
| submit | `ucDMDataManager2$Search1$btn_Search` |  |
| submit | `ucDMDataManager2$DM_QuickAddApm1$btn_Submit` |  |
| submit | `ucDMDataManager2$List1$btn_Command` |  |
| button | `` |  |
| button | `` |  |
| button | `` |  |
| text | `ucDMDataManager2$Paging21$txt_PageIndex` |  |
| submit | `ucDMDataManager2$Paging21$btn_Go` |  |
| select | `ucDMDataManager2$Paging21$ddl_PageSize` |  |
