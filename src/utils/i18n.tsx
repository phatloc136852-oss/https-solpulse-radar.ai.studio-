import React, { createContext, useContext, useState } from 'react';

export type Language = 'vi' | 'en';

interface LanguageContextType {
  lang: Language;
  setLang: (lang: Language) => void;
  t: (key: string) => string;
}

const translations: Record<Language, Record<string, string>> = {
  vi: {
    // TopBar
    'topbar.radar': 'Radar',
    'topbar.cai': 'Module CAI',
    'topbar.kols': 'KOL & Anti-Bot',
    'topbar.paper': 'Kiểm thử 1 SOL',
    'topbar.alerts': 'Thông báo',
    'topbar.sources': 'Nguồn dữ liệu',
    'topbar.observer': 'Cố vấn AI',
    'topbar.supabase_db': 'Supabase DB',
    'topbar.supabase_preview': 'Preview Độc Lập',
    'topbar.supabase_missing': 'Thiếu bảng SQL',
    'topbar.supabase_setup': 'Cài Supabase',
    'topbar.notifications_on': 'Đã bật thông báo',
    'topbar.notifications_off': 'Bật thông báo đẩy',

    // CriteriaBar
    'criteria.scan_now': 'Quét ngay',
    'criteria.scanning': 'Đang quét...',
    'criteria.discover_trending': 'Săn Top Trending',
    'criteria.next_scan': 'Quét tiếp sau',
    'criteria.auto_scan_active': 'Quét tự động mỗi 15s',
    'criteria.filters_title': 'Tiêu chí lọc 5 cổng Radar',
    'criteria.mc_label': 'Vốn hóa (MC)',
    'criteria.age_label': 'Tuổi token',
    'criteria.holders_label': 'Holders tối thiểu',
    'criteria.interactions_label': 'Tương tác X tối thiểu',
    'criteria.min_followers_label': 'Followers KOL tối thiểu',
    'criteria.exclude_bots': 'Loại trừ Bot',
    'criteria.apply': 'Áp dụng',

    // RadarTable
    'radar.title': 'Bảng Săn Kèo Radar (5 Cổng)',
    'radar.subtitle': 'Theo dõi thời gian thực các token Solana vượt qua phễu kiểm định 5 cổng.',
    'radar.search_placeholder': 'Tìm theo tên, ký hiệu hoặc CA...',
    'radar.all_tokens': 'Tất cả token',
    'radar.matched_only': 'Đạt 5/5',
    'radar.partial': 'Đạt 3-4 cổng',
    'radar.symbol': 'Token',
    'radar.mc': 'Market Cap',
    'radar.age': 'Tuổi',
    'radar.holders': 'Holders',
    'radar.caller': 'KOL Call',
    'radar.gates': '5 Cổng Radar',
    'radar.signal': 'Tín hiệu',
    'radar.actions': 'Hành động',
    'radar.inspect': 'Chi tiết',
    'radar.no_tokens': 'Chưa tìm thấy token nào khớp tiêu chí hiện tại.',

    // CaiModuleView
    'cai.title': 'Bộ não CAI (Deep Learning Core)',
    'cai.subtitle': 'Học tự động từ kết quả chốt lời / cắt lỗ thực tế, tối ưu trọng số và thẩm định lệnh trước khi vào.',
    'cai.status_active': 'CAI đang hoạt động',
    'cai.status_paused': 'Đang tạm dừng',
    'cai.min_score': 'Ngưỡng điểm tối thiểu',
    'cai.retrain': 'Huấn luyện lại ngay',
    'cai.reset': 'Đặt lại lệnh CAI',
    'cai.config': 'Cấu hình CAI',

    // KolDirectory
    'kol.title': 'Thư viện KOL & Phân tích Chống Bot',
    'kol.subtitle': 'Phân tích hành vi, tần suất đăng bài, chỉ số tương tác và phát hiện mạng lưới co-blast.',
    'kol.search': 'Tìm KOL theo handle (@handle)...',
    'kol.add_watchlist': 'Thêm KOL theo dõi',
    'kol.handle': 'Tài khoản X',
    'kol.followers': 'Followers',
    'kol.calls_count': 'Số bài call',
    'kol.win_rate': 'Tỷ lệ thắng',
    'kol.verdict': 'Phân loại',
    'kol.bot_score': 'Điểm Bot',

    // PaperTradingView
    'paper.title': 'Buồng Kiểm Thử Giao Dịch (Paper Trading 1 SOL)',
    'paper.subtitle': 'Kiểm thử chiến lược tự động với vốn 1 SOL, so sánh Sandbox (5 Cổng Radar) và Standard Benchmark (TP20/SL10).',
    'paper.open_positions': 'Lệnh đang mở',
    'paper.closed_positions': 'Lệnh đã đóng',
    'paper.stats': 'Thống kê hiệu suất',
    'paper.seed_matched': 'Nạp nhanh kèo đạt chuẩn',
    'paper.reset': 'Làm mới buồng kiểm thử',

    // PushAlertCenter
    'alerts.title': 'Trung tâm Thông báo & Sự kiện Real-time',
    'alerts.subtitle': 'Lịch sử cảnh báo các token đạt 5 cổng Radar và tín hiệu xác nhận đa nguồn.',
    'alerts.test_push': 'Thử nghiệm thông báo',
    'alerts.clear': 'Xóa lịch sử',

    // DataSourcesView
    'sources.title': 'Nguồn Săn Dữ Liệu & API Kết Nối',
    'sources.subtitle': 'Quản lý các nguồn cào tự động: GMGN, DexScreener, GeckoTerminal, Telegram và X Search API.',
    'sources.add_tg': 'Thêm kênh Telegram',
    'sources.add_kw': 'Thêm từ khóa DexScreener',

    // ObserverView
    'observer.title': 'Cố vấn AI & Giám sát Kiến trúc Hệ thống',
    'observer.subtitle': 'Đánh giá toàn diện 6 tầng kiến trúc, phân tích định lượng MFE/MAE và tư vấn chiến lược từ Google Gemini.',
    'observer.analyze': 'Phân tích chiến lược',
  },
  en: {
    // TopBar
    'topbar.radar': 'Radar',
    'topbar.cai': 'CAI Module',
    'topbar.kols': 'KOL & Anti-Bot',
    'topbar.paper': 'Paper Trading (1 SOL)',
    'topbar.alerts': 'Alerts',
    'topbar.sources': 'Data Sources',
    'topbar.observer': 'AI Advisor',
    'topbar.supabase_db': 'Supabase DB',
    'topbar.supabase_preview': 'Isolated Preview',
    'topbar.supabase_missing': 'Missing SQL Tables',
    'topbar.supabase_setup': 'Setup Supabase',
    'topbar.notifications_on': 'Notifications On',
    'topbar.notifications_off': 'Enable Push',

    // CriteriaBar
    'criteria.scan_now': 'Scan Now',
    'criteria.scanning': 'Scanning...',
    'criteria.discover_trending': 'Hunt Trending',
    'criteria.next_scan': 'Next scan in',
    'criteria.auto_scan_active': 'Auto-scan every 15s',
    'criteria.filters_title': '5-Gate Radar Filter Criteria',
    'criteria.mc_label': 'Market Cap (MC)',
    'criteria.age_label': 'Token Age',
    'criteria.holders_label': 'Min Holders',
    'criteria.interactions_label': 'Min X Interactions',
    'criteria.min_followers_label': 'Min KOL Followers',
    'criteria.exclude_bots': 'Exclude Bots',
    'criteria.apply': 'Apply',

    // RadarTable
    'radar.title': 'Radar Signal Table (5 Gates)',
    'radar.subtitle': 'Real-time tracking of Solana tokens passing the 5-gate validation funnel.',
    'radar.search_placeholder': 'Search by name, symbol, or CA...',
    'radar.all_tokens': 'All Tokens',
    'radar.matched_only': 'Passed 5/5',
    'radar.partial': 'Passed 3-4 Gates',
    'radar.symbol': 'Token',
    'radar.mc': 'Market Cap',
    'radar.age': 'Age',
    'radar.holders': 'Holders',
    'radar.caller': 'KOL Call',
    'radar.gates': '5 Radar Gates',
    'radar.signal': 'Signal',
    'radar.actions': 'Actions',
    'radar.inspect': 'Inspect',
    'radar.no_tokens': 'No tokens match the current filter criteria.',

    // CaiModuleView
    'cai.title': 'CAI Deep Learning Core',
    'cai.subtitle': 'Automatically learns from actual TP/SL outcomes, optimizes weights, and pre-screens signals.',
    'cai.status_active': 'CAI Active',
    'cai.status_paused': 'Paused',
    'cai.min_score': 'Min Score Threshold',
    'cai.retrain': 'Retrain Now',
    'cai.reset': 'Reset CAI Calls',
    'cai.config': 'CAI Configuration',

    // KolDirectory
    'kol.title': 'KOL Library & Anti-Bot Analytics',
    'kol.subtitle': 'Behavior analysis, posting cadence, interaction metrics, and co-blast cluster detection.',
    'kol.search': 'Search KOL by handle (@handle)...',
    'kol.add_watchlist': 'Add KOL Watchlist',
    'kol.handle': 'X Handle',
    'kol.followers': 'Followers',
    'kol.calls_count': 'Calls Count',
    'kol.win_rate': 'Win Rate',
    'kol.verdict': 'Verdict',
    'kol.bot_score': 'Bot Score',

    // PaperTradingView
    'paper.title': 'Paper Trading Sandbox (1 SOL)',
    'paper.subtitle': 'Automated strategy testing with 1 SOL capital, comparing Sandbox (5 Radar Gates) vs Standard Benchmark (TP20/SL10).',
    'paper.open_positions': 'Open Positions',
    'paper.closed_positions': 'Closed Positions',
    'paper.stats': 'Performance Stats',
    'paper.seed_matched': 'Quick Seed Matched',
    'paper.reset': 'Reset Sandbox',

    // PushAlertCenter
    'alerts.title': 'Real-time Alerts & Events Center',
    'alerts.subtitle': 'History of alerts for tokens reaching 5 Radar Gates and multi-source confirmation signals.',
    'alerts.test_push': 'Test Notification',
    'alerts.clear': 'Clear History',

    // DataSourcesView
    'sources.title': 'Data Sources & Connected APIs',
    'sources.subtitle': 'Manage automated scrapers: GMGN, DexScreener, GeckoTerminal, Telegram, and X Search API.',
    'sources.add_tg': 'Add Telegram Channel',
    'sources.add_kw': 'Add DexScreener Keyword',

    // ObserverView
    'observer.title': 'AI Advisor & System Architecture Monitor',
    'observer.subtitle': 'Comprehensive 6-layer architectural audit, MFE/MAE quantitative analysis, and Google Gemini strategy advisory.',
    'observer.analyze': 'Analyze Strategy',
  },
};

const LanguageContext = createContext<LanguageContextType>({
  lang: 'vi',
  setLang: () => {},
  t: (key) => key,
});

export function LanguageProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLangState] = useState<Language>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('solpulse_lang');
      if (saved === 'en' || saved === 'vi') return saved;
    }
    return 'vi';
  });

  const setLang = (newLang: Language) => {
    setLangState(newLang);
    if (typeof window !== 'undefined') {
      localStorage.setItem('solpulse_lang', newLang);
    }
  };

  const t = (key: string): string => {
    return translations[lang]?.[key] || translations.vi[key] || key;
  };

  return (
    <LanguageContext.Provider value={{ lang, setLang, t }}>
      {children}
    </LanguageContext.Provider>
  );
}

export function useLanguage() {
  return useContext(LanguageContext);
}
