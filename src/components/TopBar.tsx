import {
  Film,
  Image as ImageIcon,
  Infinity as InfinityIcon,
  Paintbrush,
  Radar,
  Upload,
  Wand2,
} from 'lucide-react';
import React from 'react';

export type AppTab = 'image' | 'video' | 'meta' | 'scanner' | 'brush' | 'enhance';

interface TopBarProps {
  activeTab: AppTab;
  onTabChange: (tab: AppTab) => void;
  onUploadClick: () => void;
  imageCount: number;
}

export const TopBar: React.FC<TopBarProps> = ({
  activeTab,
  onTabChange,
  onUploadClick,
  imageCount,
}) => {
  const tabs: Array<{ id: AppTab; label: string; icon: React.ReactNode }> = [
    {
      id: 'image',
      label: 'Xóa Logo Ảnh',
      icon: <ImageIcon size={15} />,
    },
    {
      id: 'video',
      label: 'Xóa Logo Video',
      icon: <Film size={15} />,
    },
    {
      id: 'meta',
      label: 'Xóa Logo Meta AI',
      icon: <InfinityIcon size={15} />,
    },
    {
      id: 'scanner',
      label: 'Quét Metadata / SynthID',
      icon: <Radar size={15} />,
    },
    {
      id: 'brush',
      label: 'Tẩy Tự Do',
      icon: <Paintbrush size={15} />,
    },
    {
      id: 'enhance',
      label: 'Làm Nét Ảnh & Video',
      icon: <Wand2 size={15} />,
    },
  ];

  return (
    <header className="topbar glass-panel">
      <div className="brand-group">
        <div className="brand-icon" aria-hidden="true">
          <svg width="21" height="21" viewBox="0 0 24 24" fill="none">
            <path
              d="M12 2C12.7 7.4 16.6 11.3 22 12C16.6 12.7 12.7 16.6 12 22C11.3 16.6 7.4 12.7 2 12C7.4 11.3 11.3 7.4 12 2Z"
              fill="white"
            />
          </svg>
        </div>
        <div>
          <div className="brand-title">
            AuraErase
            <span className="brand-badge">PRO · SYNTHID</span>
          </div>
          <div className="brand-sub">Xóa Logo Gemini / Omni &amp; Quét Metadata AI</div>
        </div>
      </div>

      <nav className="mode-switcher" aria-label="Chọn công cụ">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={`mode-tab ${activeTab === tab.id ? 'active' : ''}`}
            onClick={() => onTabChange(tab.id)}
          >
            {tab.icon}
            <span>{tab.label}</span>
          </button>
        ))}
      </nav>

      <div className="topbar-actions">
        {activeTab === 'image' && (
          <button type="button" className="btn btn-ghost" onClick={onUploadClick}>
            <Upload size={15} />
            <span>{imageCount > 0 ? `Thêm ảnh (${imageCount})` : 'Tải ảnh lên'}</span>
          </button>
        )}
      </div>
    </header>
  );
};
