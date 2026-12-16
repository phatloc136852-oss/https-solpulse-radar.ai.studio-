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
    'criteria.realtime_active': 'Săn chủ động Realtime',
    'criteria.reconnecting': 'Đang kết nối lại...',
    'criteria.adjust_filters': 'Điều chỉnh bộ lọc',
    'criteria.hunt_kols': 'Săn KOL & CA mới',
    'criteria.hunting_kols': 'Đang săn KOL...',
    'criteria.scan_now': 'Quét ngay',
    'criteria.syncing': 'Đang đồng bộ...',
    'criteria.mc_min': 'MC tối thiểu (USD)',
    'criteria.mc_max': 'MC tối đa (USD)',
    'criteria.age_min': 'Tuổi tối thiểu (giờ)',
    'criteria.age_max': 'Tuổi tối đa (ngày)',
    'criteria.min_holders': 'Holders tối thiểu',
    'criteria.min_smart_money': 'Smart Money tối thiểu',
    'criteria.min_gmgn_kol': 'KOL GMGN tối thiểu',
    'criteria.min_interactions': 'Tương tác X tối thiểu',
    'criteria.min_followers': 'Follower KOL tối thiểu',
    'criteria.min_views': 'Lượt xem bài X tối thiểu',
    'criteria.exclude_bots': 'Loại tài khoản Bot X',
    'criteria.reset_default': 'Mặc định ($100K-$170K · 6h-7d · 420+ · SM≥25 · gKOL≥5)',
    'criteria.applying': 'Đang áp dụng...',
    'criteria.apply_filters': 'Áp dụng bộ lọc',

    // RadarTable
    'radar.title': 'Bảng Săn Kèo Radar (5 Cổng)',
    'radar.subtitle': 'Theo dõi thời gian thực các token Solana vượt qua phễu kiểm định 5 cổng.',
    'radar.search_placeholder': 'Tìm theo tên, ký hiệu hoặc CA...',
    'radar.summary_matched': 'Ca đạt đủ 5 điều kiện - SMT',
    'radar.summary_partial': 'Ca gần đạt (Theo dõi sát)',
    'radar.summary_multicall': 'Tín hiệu Multi-Call độc lập',
    'radar.summary_kols': 'KOL thật / Chặn Bot',
    'radar.tab_all': 'Tất cả',
    'radar.tab_matched': 'Đạt 5/5 điều kiện',
    'radar.tab_partial': 'Gần đạt (3–4/5)',
    'radar.tab_pending': 'Đang kiểm tra',
    'radar.tab_rejected': 'Không đạt',
    'radar.multicall_btn': 'Multi-Call độc lập',
    'radar.th_token': 'Token & CA',
    'radar.th_mcat': 'MC/AT',
    'radar.th_mc': 'MC (Live)',
    'radar.th_lp': 'LP',
    'radar.th_age': 'Tuổi token',
    'radar.th_holders': 'Holders',
    'radar.th_caller': 'KOL gọi & Tương tác X',
    'radar.th_signal': 'THDN',
    'radar.th_gates': 'Kiểm tra 5 cổng',
    'radar.th_links': 'Liên kết',
    'radar.sort_priority': 'Ưu tiên đạt chuẩn',
    'radar.sort_mc': 'Market Cap cao nhất',
    'radar.sort_holders': 'Holders nhiều nhất',
    'radar.sort_engagement': 'Tương tác X cao nhất',
    'radar.sort_age': 'Tuổi mới nhất',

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
    'criteria.realtime_active': 'Active Realtime Hunting',
    'criteria.reconnecting': 'Reconnecting...',
    'criteria.adjust_filters': 'Adjust Filters',
    'criteria.hunt_kols': 'Hunt New KOLs & CAs',
    'criteria.hunting_kols': 'Hunting KOLs...',
    'criteria.scan_now': 'Scan Now',
    'criteria.syncing': 'Syncing...',
    'criteria.mc_min': 'Min MC (USD)',
    'criteria.mc_max': 'Max MC (USD)',
    'criteria.age_min': 'Min Age (hours)',
    'criteria.age_max': 'Max Age (days)',
    'criteria.min_holders': 'Min Holders',
    'criteria.min_smart_money': 'Min Smart Money',
    'criteria.min_gmgn_kol': 'Min GMGN KOLs',
    'criteria.min_interactions': 'Min X Interactions',
    'criteria.min_followers': 'Min KOL Followers',
    'criteria.min_views': 'Min X Views',
    'criteria.exclude_bots': 'Exclude Bot Accounts',
    'criteria.reset_default': 'Default ($100K-$170K · 6h-7d · 420+ · SM≥25 · gKOL≥5)',
    'criteria.applying': 'Applying...',
    'criteria.apply_filters': 'Apply Filters',

    // RadarTable
    'radar.title': 'Radar Signal Table (5 Gates)',
    'radar.subtitle': 'Real-time tracking of Solana tokens passing the 5-gate validation funnel.',
    'radar.search_placeholder': 'Search by name, symbol, or CA...',
    'radar.summary_matched': 'Tokens passed 5/5 gates',
    'radar.summary_partial': 'Partial match (3-4/5 gates)',
    'radar.summary_multicall': 'Independent Multi-Call signals',
    'radar.summary_kols': 'Genuine KOLs / Bot Blocked',
    'radar.tab_all': 'All',
    'radar.tab_matched': 'Passed 5/5 Gates',
    'radar.tab_partial': 'Partial (3-4/5)',
    'radar.tab_pending': 'Pending',
    'radar.tab_rejected': 'Rejected',
    'radar.multicall_btn': 'Independent Multi-Call',
    'radar.th_token': 'Token & CA',
    'radar.th_mcat': 'MC/AT',
    'radar.th_mc': 'MC (Live)',
    'radar.th_lp': 'LP',
    'radar.th_age': 'Token Age',
    'radar.th_holders': 'Holders',
    'radar.th_caller': 'KOL Call & X Engagement',
    'radar.th_signal': 'Multi-Source Signal',
    'radar.th_gates': '5-Gate Check',
    'radar.th_links': 'Links',
    'radar.sort_priority': 'Priority Status',
    'radar.sort_mc': 'Highest Market Cap',
    'radar.sort_holders': 'Most Holders',
    'radar.sort_engagement': 'Highest X Engagement',
    'radar.sort_age': 'Newest Age',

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
