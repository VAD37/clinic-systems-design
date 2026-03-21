# Vietmis Site Structure — Scout Findings
Date: 2026-03-21 16:12 (UTC)
Target: https://clinic.vietmis.vn

> Site uses iframe (#dm_ifrm_main) for content. All URLs below are iframe paths
> that can also be loaded directly as standalone pages.

---

## Complete Site Map

| Group | Item | URL |
|-------|------|-----|
| Bệnh nhân | Danh sách bệnh nhân | `/_a1_1-117_14-patient_2-1.html` |
| Bệnh nhân | Quản lý file | `/_a1_1-117_14-files_2-1.html` |
| Bệnh nhân | Giấy giới thiệu | `/_a1_1-117_14-PTrans_2-1.html` |
| Bệnh nhân | Hẹn tái khám | `/_a1_1-117_14-cal_2-1.html` |
| Lịch hẹn | Quản lý lịch hẹn | `/_a1_1-117_14-apm_2-1.html` |
| Lịch hẹn | Lịch hẹn hôm nay | `/_a1_1-117_14-patienttoday_2-1.html` |
| Lịch hẹn | Block lịch hẹn | `/_a1_1-117_14-apblock_2-1.html` |
| Lịch hẹn | Nơi phẩu thuật | `/_a1_1-117_14-src1_2-1.html` |
| Lịch hẹn | BS chỉ định | `/_a1_1-117_14-src2_2-1.html` |
| Khám bệnh | Đơn thuốc | `/_a1_1-117_14-presc_2-1.html` |
| Khám bệnh | Phiếu chỉ định CLS | `/_a1_1-117_14-pcd_2-1.html` |
| Khám bệnh | Phiếu phẫu thuật | `/_a1_1-117_14-ppt_2-1.html` |
| Thu Chi | Hóa đơn | `/_a1_1-117_14-bills_2-1.html` |
| Thu Chi | Phiếu thu | `/_a1_1-117_14-rvoucher_2-1.html` |
| Thu Chi | Phiếu chi | `/_a1_1-117_14-pvoucher_2-1.html` |
| Thu Chi | Sổ quỹ | `/_a1_1-117_14-ledger_2-1.html` |
| Thuốc | Thuốc - Vật tư | `/_a1_1-117_14-drugadm_2-1.html` |
| Thuốc | Nhập kho | `/_a1_1-117_14-wi_2-1.html` |
| Thuốc | Tình trạng lô thuốc / vật tư | `/_a1_1-117_14-dblock_2-1.html` |
| Báo cáo | Số liệu thu chi | `/_a1_1-117_14-statistic_6-1_2-1.html` |
| Báo cáo | Khoản mục thu chi | `/_a1_1-117_14-statistic_6-2_2-1.html` |
| Báo cáo | Công nợ Khách hàng | `/_a1_1-117_14-congno_2-1.html` |
| Báo cáo | Công nợ Nhà cung cấp | `/_a1_1-117_14-congnoncc_2-1.html` |
| Báo cáo | Thống kê thuốc - vật tư | `/_a1_1-117_14-druglist01_2-1.html` |
| Báo cáo | Thống kê Dịch vụ | `/_a1_1-117_14-srvlist01_2-1.html` |
| Báo cáo | Thống kê Chỉ định CLS | `/_a1_1-117_14-statistic_6-54_2-1.html` |
| Báo cáo | Nhập-Xuất-Tồn Thuốc | `/_a1_1-117_14-statistic_6-56_2-1.html` |
| Báo cáo | Danh sách Bệnh nhân khám | `/_a1_1-117_14-plist01_2-1.html` |
| Cài đặt | Cài đặt chung | `/_a1_1-113_14-office_4-1_2-1.html` |
| Cài đặt | Tài khoản đăng nhập | `/_a1_1-117_14-account_2-1.html` |
| Cài đặt | Nhóm người dùng | `/_a1_1-117_14-groupadm_2-1.html` |
| Cài đặt | Gợi ý mẫu | `/_a1_1-117_14-tips_2-1.html` |
| Cài đặt | Đơn thuốc mẫu | `/_a1_1-117_14-presctmp_2-1.html` |
| Cài đặt | Danh mục | `/_a1_1-117_14-cat_2-1.html` |
| Cài đặt | Dịch vụ | `/_a1_1-117_14-serviceadm_2-1.html` |
| Cài đặt | Chỉ định CLS | `/_a1_1-117_14-testadm_2-1.html` |
| Cài đặt | Dịch vụ trong Đ.thuốc | `/_a1_1-117_14-xutri_2-1.html` |
| Cài đặt | Thuốc - Vật tư (không kích hoạt) | `/_a1_1-117_14-drugadm0_2-1.html` |
| Cài đặt | Khoản mục Phiếu thu | `/_a1_1-117_14-cateb3_2-1.html` |
| Cài đặt | Khoản mục Phiếu chi | `/_a1_1-117_14-cateb5_2-1.html` |
| Cài đặt | Tài khoản tiền | `/_a1_1-117_14-cateb4_2-1.html` |
| Cài đặt | Nhà cung cấp | `/_a1_1-117_14-Supplier_2-1.html` |

## Bệnh nhân > Danh sách bệnh nhân

**URL**: `/_a1_1-117_14-patient_2-1.html`
**Screenshot**: `screenshots/2026-03-21/01-B_nh_nh_n-Danh_s_ch_b_nh_nh_n.png`

### Table Columns
**Table 1**: Mã bệnh nhân | Họ tên | Chẩn đoán mới nhất | Giới tính | Tuổi | Điện thoại | Ngày tạo | Ngày khám | Đ.Hẹn | PPT | PCĐ | Kê đơn | Lập HĐ | ... | Sửa | Xóa

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 093571271 | `tel:093571271` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000( Sdt em dâu) | `tel:0900000000( Sdt em dâu)` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-patient_2-1.html` |

### JS-triggered Actions
| Type | Text | onclick |
|------|------|---------|
| `input` | 1 | `goto_page(this)` |
| `input` | 2 | `goto_page(this)` |
| `input` | 3 | `goto_page(this)` |
| `input` | 4 | `goto_page(this)` |
| `input` | 5 | `goto_page(this)` |
| `input` | 6 | `goto_page(this)` |
| `input` | 7 | `goto_page(this)` |
| `input` | 8 | `goto_page(this)` |
| `input` | 122 | `goto_page(this)` |
| `input` | 123 | `goto_page(this)` |
| `input` | 124 | `goto_page(this)` |

---

## Bệnh nhân > Quản lý file

**URL**: `/_a1_1-117_14-files_2-1.html`
**Screenshot**: `screenshots/2026-03-21/02-B_nh_nh_n-Qu_n_l__file.png`

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-files_2-1.html` |

---

## Bệnh nhân > Giấy giới thiệu

**URL**: `/_a1_1-117_14-PTrans_2-1.html`
**Screenshot**: `screenshots/2026-03-21/03-B_nh_nh_n-Gi_y_gi_i_thi_u.png`

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-PTrans_2-1.html` |

---

## Bệnh nhân > Hẹn tái khám

**URL**: `/_a1_1-117_14-cal_2-1.html`
**Screenshot**: `screenshots/2026-03-21/04-B_nh_nh_n-H_n_t_i_kh_m.png`

### Table Columns
**Table 1**: # | Ngày | Giờ | Họ tên | Điện thoại | Nơi phẩu thuật | BS khám | Trạng thái | Ghi chú | Chẩn đoán mới nhất | Đổi giờ | Hồ sơ | PCĐ | Kê đơn | Sửa | Xóa
**Table 2**: CN | T2 | T3 | T4 | T5 | T6 | T7
**Table 3**: CN | T2 | T3 | T4 | T5 | T6 | T7

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-cal_2-1.html` |

### JS-triggered Actions
| Type | Text | onclick |
|------|------|---------|
| `input` | 1 | `goto_page(this)` |
| `input` | 2 | `goto_page(this)` |
| `input` | 3 | `goto_page(this)` |
| `input` | 4 | `goto_page(this)` |
| `input` | 5 | `goto_page(this)` |

---

## Lịch hẹn > Quản lý lịch hẹn

**URL**: `/_a1_1-117_14-apm_2-1.html`
**Screenshot**: `screenshots/2026-03-21/05-L_ch_h_n-Qu_n_l__l_ch_h_n.png`

### Table Columns
**Table 1**: # | Ngày | Giờ | Họ tên | Điện thoại | Nơi phẩu thuật | BS khám | Tái khám | Trạng thái | Ghi chú | Chẩn đoán mới nhất | Đổi giờ | Hồ sơ | PCĐ | Kê đơn | Xóa
**Table 2**: CN | T2 | T3 | T4 | T5 | T6 | T7
**Table 3**: CN | T2 | T3 | T4 | T5 | T6 | T7

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 09000000005 | `tel:09000000005` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `a` | GET | 0900000000 | `tel:0900000000` |
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-apm_2-1.html` |

### JS-triggered Actions
| Type | Text | onclick |
|------|------|---------|
| `input` | 1 | `goto_page(this)` |
| `input` | 2 | `goto_page(this)` |
| `input` | 3 | `goto_page(this)` |

---

## Lịch hẹn > Lịch hẹn hôm nay

**URL**: `/_a1_1-117_14-patienttoday_2-1.html`
**Screenshot**: `screenshots/2026-03-21/06-L_ch_h_n-L_ch_h_n_h_m_nay.png`

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-patienttoday_2-1.html` |

---

## Lịch hẹn > Block lịch hẹn

**URL**: `/_a1_1-117_14-apblock_2-1.html`
**Screenshot**: `screenshots/2026-03-21/07-L_ch_h_n-Block_l_ch_h_n.png`

### Table Columns
**Table 1**: ID | Tên | Thời gian | Kích hoạt | Sửa | Xóa

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-apblock_2-1.html` |

---

## Lịch hẹn > Nơi phẩu thuật

**URL**: `/_a1_1-117_14-src1_2-1.html`
**Screenshot**: `screenshots/2026-03-21/08-L_ch_h_n-N_i_ph_u_thu_t.png`

### Table Columns
**Table 1**: ID | Tên | Số lần sử dụng | Kích hoạt | Sửa | Xóa

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-src1_2-1.html` |

---

## Lịch hẹn > BS chỉ định

**URL**: `/_a1_1-117_14-src2_2-1.html`
**Screenshot**: `screenshots/2026-03-21/09-L_ch_h_n-BS_ch____nh.png`

### Table Columns
**Table 1**: ID | Tên | Số lần sử dụng | Kích hoạt | Sửa | Xóa

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-src2_2-1.html` |

---

## Khám bệnh > Đơn thuốc

**URL**: `/_a1_1-117_14-presc_2-1.html`
**Screenshot**: `screenshots/2026-03-21/10-Kh_m_b_nh-__n_thu_c.png`

### Table Columns
**Table 1**: # | Mã đơn thuốc | Bệnh nhân | Chẩn đoán | Ngày tái khám | Người lập | Ngày tạo | Xem | In | Lập HĐ | Sửa | Xóa
**Table 2**: CN | T2 | T3 | T4 | T5 | T6 | T7
**Table 3**: CN | T2 | T3 | T4 | T5 | T6 | T7

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-presc_2-1.html` |

### JS-triggered Actions
| Type | Text | onclick |
|------|------|---------|
| `input` | 1 | `goto_page(this)` |
| `input` | 2 | `goto_page(this)` |
| `input` | 3 | `goto_page(this)` |

### XHR Calls During Load
| Method | URL | Body |
|--------|-----|------|
| GET | `/Scripts/FM/jquery.form.js?_=1774109549370` | `` |
| POST | `/fmgr.axd` | `action=init` |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` |
| POST | `/fmgr.axd` | `action=info` |

---

## Khám bệnh > Phiếu chỉ định CLS

**URL**: `/_a1_1-117_14-pcd_2-1.html`
**Screenshot**: `screenshots/2026-03-21/11-Kh_m_b_nh-Phi_u_ch____nh_CLS.png`

### Table Columns
**Table 1**: CN | T2 | T3 | T4 | T5 | T6 | T7
**Table 2**: CN | T2 | T3 | T4 | T5 | T6 | T7

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-pcd_2-1.html` |

### XHR Calls During Load
| Method | URL | Body |
|--------|-----|------|
| GET | `/Scripts/FM/jquery.form.js?_=1774109551641` | `` |
| POST | `/fmgr.axd` | `action=init` |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` |
| POST | `/fmgr.axd` | `action=info` |

---

## Khám bệnh > Phiếu phẫu thuật

**URL**: `/_a1_1-117_14-ppt_2-1.html`
**Screenshot**: `screenshots/2026-03-21/12-Kh_m_b_nh-Phi_u_ph_u_thu_t.png`

### Table Columns
**Table 1**: CN | T2 | T3 | T4 | T5 | T6 | T7
**Table 2**: CN | T2 | T3 | T4 | T5 | T6 | T7

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-ppt_2-1.html` |

### XHR Calls During Load
| Method | URL | Body |
|--------|-----|------|
| GET | `/Scripts/FM/jquery.form.js?_=1774109553913` | `` |
| POST | `/fmgr.axd` | `action=init` |
| POST | `/fmgr.axd` | `action=dirfile&dir=%2F&sort=4&sortAsc=false&search=` |
| POST | `/fmgr.axd` | `action=info` |

---

## Báo cáo > Số liệu thu chi

**URL**: `/_a1_1-117_14-statistic_6-1_2-1.html`
**Screenshot**: `screenshots/2026-03-21/13-B_o_c_o-S__li_u_thu_chi.png`

### Table Columns
**Table 1**: Tên tài khoản | Tổng thu | Tổng chi | Số dư
**Table 2**: Ngày | Tổng thu | Tổng chi | Số dư | Số lượngĐơn thuốc | Hóa đơnThuốc | Hóa đơnDịch vụ
**Table 3**: Tên hạng mục (Thuốc / VTYT / Dịch vụ ...) | Doanh thu | Số hóa đơn
**Table 4**: Tên hạng mục (Thuốc / VTYT / Dịch vụ ...) | Số lượng | Số hóa đơn
**Table 5**: CN | T2 | T3 | T4 | T5 | T6 | T7

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-statistic_6-1_2-1.html` |

### XHR Calls During Load
| Method | URL | Body |
|--------|-----|------|
| POST | `/ajaxh.axd` | `action=statistic1&d1=2018_1_1&d2=2018_1_1&dt=4` |

---

## Báo cáo > Khoản mục thu chi

**URL**: `/_a1_1-117_14-statistic_6-2_2-1.html`
**Screenshot**: `screenshots/2026-03-21/14-B_o_c_o-Kho_n_m_c_thu_chi.png`

### Table Columns
**Table 1**: STT | Khoản mục | Tổng thu
**Table 2**: STT | Khoản mục | Tổng chi
**Table 3**: CN | T2 | T3 | T4 | T5 | T6 | T7
**Table 4**: CN | T2 | T3 | T4 | T5 | T6 | T7

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-statistic_6-2_2-1.html` |

### XHR Calls During Load
| Method | URL | Body |
|--------|-----|------|
| POST | `/ajaxh.axd` | `action=statistic2&d1=2018_1_1&d2=2018_1_1&dt=4` |

---

## Báo cáo > Công nợ Khách hàng

**URL**: `/_a1_1-117_14-congno_2-1.html`
**Screenshot**: `screenshots/2026-03-21/15-B_o_c_o-C_ng_n__Kh_ch_h_ng.png`

### Table Columns
**Table 1**: Mã bệnh nhân | Họ tên | Giới tính | Điện thoại | Địa chỉ | Tổng tiền | Đã thanh toán | Cần thu

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-congno_2-1.html` |

### JS-triggered Actions
| Type | Text | onclick |
|------|------|---------|
| `input` | 1 | `goto_page(this)` |
| `input` | 2 | `goto_page(this)` |

---

## Báo cáo > Công nợ Nhà cung cấp

**URL**: `/_a1_1-117_14-congnoncc_2-1.html`
**Screenshot**: `screenshots/2026-03-21/16-B_o_c_o-C_ng_n__Nh__cung_c_p.png`

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-congnoncc_2-1.html` |

---

## Báo cáo > Thống kê thuốc - vật tư

**URL**: `/_a1_1-117_14-druglist01_2-1.html`
**Screenshot**: `screenshots/2026-03-21/17-B_o_c_o-Th_ng_k__thu_c_-_v_t_t_.png`

### Table Columns
**Table 1**: # | Ngày | Bệnh nhân | Tên Thuốc/ Vật tư | Danh mục | Hóa đơn | Số tiền
**Table 2**: CN | T2 | T3 | T4 | T5 | T6 | T7
**Table 3**: CN | T2 | T3 | T4 | T5 | T6 | T7

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-druglist01_2-1.html` |

### JS-triggered Actions
| Type | Text | onclick |
|------|------|---------|
| `input` | 1 | `goto_page(this)` |
| `input` | 2 | `goto_page(this)` |
| `input` | 3 | `goto_page(this)` |
| `input` | 4 | `goto_page(this)` |
| `input` | 5 | `goto_page(this)` |
| `input` | 6 | `goto_page(this)` |
| `input` | 7 | `goto_page(this)` |
| `input` | 8 | `goto_page(this)` |
| `input` | 13 | `goto_page(this)` |
| `input` | 14 | `goto_page(this)` |
| `input` | 15 | `goto_page(this)` |

---

## Báo cáo > Thống kê Dịch vụ

**URL**: `/_a1_1-117_14-srvlist01_2-1.html`
**Screenshot**: `screenshots/2026-03-21/18-B_o_c_o-Th_ng_k__D_ch_v_.png`

### Table Columns
**Table 1**: # | Ngày | Bệnh nhân | Tên dịch vụ | Danh mục | Hóa đơn | Số tiền
**Table 2**: CN | T2 | T3 | T4 | T5 | T6 | T7
**Table 3**: CN | T2 | T3 | T4 | T5 | T6 | T7

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-srvlist01_2-1.html` |

### JS-triggered Actions
| Type | Text | onclick |
|------|------|---------|
| `input` | 1 | `goto_page(this)` |
| `input` | 2 | `goto_page(this)` |

---

## Báo cáo > Thống kê Chỉ định CLS

**URL**: `/_a1_1-117_14-statistic_6-54_2-1.html`
**Screenshot**: `screenshots/2026-03-21/19-B_o_c_o-Th_ng_k__Ch____nh_CLS.png`

### Table Columns
**Table 1**: CN | T2 | T3 | T4 | T5 | T6 | T7
**Table 2**: CN | T2 | T3 | T4 | T5 | T6 | T7

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-statistic_6-54_2-1.html` |

### XHR Calls During Load
| Method | URL | Body |
|--------|-----|------|
| POST | `/ajaxh.axd` | `action=statistic54&d1=2018_1_1&d2=2018_1_1&dt=4&a=` |

---

## Báo cáo > Nhập-Xuất-Tồn Thuốc

**URL**: `/_a1_1-117_14-statistic_6-56_2-1.html`
**Screenshot**: `screenshots/2026-03-21/20-B_o_c_o-Nh_p-Xu_t-T_n_Thu_c.png`

### Table Columns
**Table 1**: # | Mã số | Tên | Tồn đầu | Dư đầu | SL nhập | Tiền nhập | SL xuất | Tiền xuất | Tồn cuối | Dư cuối
**Table 2**: CN | T2 | T3 | T4 | T5 | T6 | T7
**Table 3**: CN | T2 | T3 | T4 | T5 | T6 | T7

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-statistic_6-56_2-1.html` |

### XHR Calls During Load
| Method | URL | Body |
|--------|-----|------|
| POST | `/ajaxh.axd` | `action=statistic56&d1=2018_1_1&d2=2018_1_1&dt=4` |

---

## Báo cáo > Danh sách Bệnh nhân khám

**URL**: `/_a1_1-117_14-plist01_2-1.html`
**Screenshot**: `screenshots/2026-03-21/21-B_o_c_o-Danh_s_ch_B_nh_nh_n_kh_m.png`

### Table Columns
**Table 1**: # | Ngày | Mã đơn thuốc | Bệnh nhân | Chẩn đoán | Ngày tái khám | Người lập | Xem
**Table 2**: CN | T2 | T3 | T4 | T5 | T6 | T7
**Table 3**: CN | T2 | T3 | T4 | T5 | T6 | T7

### Actions with URLs
| Type | Method | Text | URL/Action |
|------|--------|------|------------|
| `form` | POST | [form] aspnetForm | `/_a1_1-117_14-plist01_2-1.html` |

### JS-triggered Actions
| Type | Text | onclick |
|------|------|---------|
| `input` | 1 | `goto_page(this)` |
| `input` | 2 | `goto_page(this)` |
| `input` | 3 | `goto_page(this)` |

---

## REST-like Direct Endpoints (manual discovery)

The site exposes clean GET endpoints for individual records by code.
Codes follow the pattern `{PREFIX}{YYMMDD}{NNN}`.

| Entity | Code pattern | Endpoint | Example | Status |
|--------|-------------|----------|---------|--------|
| Prescription (Đơn thuốc) | `DT{YYMMDD}{NNN}` | `GET /presc/{code}` | `/presc/DT990000003` | **confirmed** |
| Patient (Bệnh nhân) | `BN{YYMMDD}{NNN}` | `GET /patient/{code}` | `/patient/BN990000004` | **confirmed** |
| Invoice (Hóa đơn) | `HD{YYMMDD}{NNN}` | `GET /bills/{code}` | `/bills/HD990000002` | **confirmed** (note: `/bills/` not `/bill/`) |
| Diagnostic slip (Phiếu CĐ CLS) | `XN{YYMMDD}{NNN}` | `GET /pcd/{code}` ? | untested | no codes extracted from list |

### Confirmed detail page fields

**Patient** (`/patient/{code}`) — shows patient's prescription history:
- Ngày, Mã đơn thuốc, Chẩn đoán, Lời dặn, Ngày tái khám

**Invoice** (`/bills/{code}`) — shows invoice line items:
- Thuốc / VTYT, Đơn giá, SL, Số tiền, Dịch vụ

**Prescription** (`/presc/{code}`) — returns full detail page (fields not auto-extracted, see probe for manual inspection)

### ASP.NET form postback pattern

All list pages use ASP.NET WebForms with `__VIEWSTATE` + `__EVENTTARGET` postback.
Key hidden fields per entity:

| Page | `hdf_Table` | `hdf_SortName` | Pagination |
|------|------------|----------------|------------|
| Đơn thuốc | `presc` | `Presc_UpdateDate` | 20/page |
| Bệnh nhân | `patient` | `Patient_BillsDate` | 20/page |
| Hẹn tái khám | `cal` | `Apm_Date` | 20/page |
| Hóa đơn | `bills` | `Bills_UpdateDate` | 20/page |
| Lịch hẹn | `apm` | `Apm_UpdateDate` | 20/page |

Search: `ucDMDataManager2$Search1$txt_Search` (placeholder: "Nhập từ cần tìm")
Export: `ucDMDataManager2$Search1$btn_Export` (submit button on Đơn thuốc page)

> Full probe results: `docs/agents/vietmis-endpoints.md`

---

## XHR Endpoint Catalog (all pages)

| Method | URL | Body (sample) |
|--------|-----|---------------|
| GET | `/Scripts/FM/jquery.form.js?_=1774109549370` | `` |
| POST | `/fmgr.axd` | `action=init` |
| GET | `/Scripts/FM/jquery.form.js?_=1774109551641` | `` |
| GET | `/Scripts/FM/jquery.form.js?_=1774109553913` | `` |
| POST | `/ajaxh.axd` | `action=statistic1&d1=2018_1_1&d2=2018_1_1&dt=4` |
