import React, { useState, useRef, useEffect } from 'react';
import './Pagination.css';

export interface PaginationProps {
  currentPage: number;
  totalItems: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  onPageSizeChange?: (pageSize: number) => void;
  pageSizeOptions?: number[];
  limitLabel?: string;
  itemLabel?: string;
  showPageNumbers?: boolean;
  disabled?: boolean;
  className?: string;
  style?: React.CSSProperties;
}

export const Pagination: React.FC<PaginationProps> = ({
  currentPage,
  totalItems,
  pageSize,
  onPageChange,
  onPageSizeChange,
  pageSizeOptions = [7, 10, 15, 20, 50],
  limitLabel = 'Limit:',
  itemLabel = 'items',
  showPageNumbers = true,
  disabled = false,
  className = '',
  style,
}) => {
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsDropdownOpen(false);
      }
    };
    if (isDropdownOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isDropdownOpen]);

  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safeCurrentPage = Math.min(Math.max(1, currentPage), totalPages);

  const startRecord = totalItems === 0 ? 0 : (safeCurrentPage - 1) * pageSize + 1;
  const endRecord = totalItems === 0 ? 0 : Math.min(safeCurrentPage * pageSize, totalItems);

  // Generate page numbers with ellipses
  const getPageNumbers = (): (number | string)[] => {
    if (totalPages <= 7) {
      return Array.from({ length: totalPages }, (_, i) => i + 1);
    }

    if (safeCurrentPage <= 4) {
      return [1, 2, 3, 4, 5, '...', totalPages];
    }

    if (safeCurrentPage >= totalPages - 3) {
      return [1, '...', totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages];
    }

    return [1, '...', safeCurrentPage - 1, safeCurrentPage, safeCurrentPage + 1, '...', totalPages];
  };

  const pages = getPageNumbers();

  return (
    <div className={`app-pagination-container ${className}`} style={style}>
      {/* Left: Custom Dropdown selector */}
      <div className="app-pagination-info-group">
        {onPageSizeChange && (
          <div className="app-pagination-size-selector" ref={dropdownRef}>
            <span className="app-pagination-limit-label">{limitLabel}</span>
            <button
              type="button"
              className={`app-pagination-trigger-btn ${isDropdownOpen ? 'open' : ''}`}
              onClick={() => !disabled && setIsDropdownOpen((prev) => !prev)}
              disabled={disabled}
              aria-haspopup="listbox"
              aria-expanded={isDropdownOpen}
              title="Change rows per page"
            >
              <span className="app-pagination-trigger-text">
                {pageSize} per page
              </span>
              <svg
                className={`app-pagination-chevron ${isDropdownOpen ? 'rotated' : ''}`}
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>

            {isDropdownOpen && (
              <div className="app-pagination-popover-menu" role="listbox">
                <div className="app-pagination-popover-header">
                  <span>Display Limit</span>
                </div>
                {pageSizeOptions.map((opt) => {
                  const isSelected = opt === pageSize;
                  return (
                    <button
                      key={opt}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={`app-pagination-option-item ${isSelected ? 'selected' : ''}`}
                      onClick={() => {
                        onPageSizeChange(opt);
                        setIsDropdownOpen(false);
                      }}
                    >
                      <span>{opt} per page</span>
                      {isSelected && (
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Right: Navigation Controls */}
      <div className="app-pagination-controls">
        {/* Jump to first page */}
        {totalPages > 3 && (
          <button
            type="button"
            className="app-pagination-btn nav-step"
            disabled={safeCurrentPage <= 1 || disabled}
            onClick={() => onPageChange(1)}
            title="First page"
            aria-label="First page"
          >
            « First
          </button>
        )}

        {/* Previous page */}
        <button
          type="button"
          className="app-pagination-btn nav-step"
          disabled={safeCurrentPage <= 1 || disabled}
          onClick={() => onPageChange(Math.max(1, safeCurrentPage - 1))}
          title="Previous page"
          aria-label="Previous page"
        >
          ‹ Prev
        </button>

        {/* Numeric page buttons */}
        {showPageNumbers &&
          pages.map((p, idx) => {
            if (p === '...') {
              return (
                <span key={`ellipsis-${idx}`} className="app-pagination-ellipsis">
                  •••
                </span>
              );
            }

            const pageNum = Number(p);
            const isActive = pageNum === safeCurrentPage;

            return (
              <button
                key={`page-${pageNum}`}
                type="button"
                className={`app-pagination-btn ${isActive ? 'active' : ''}`}
                disabled={disabled}
                onClick={() => onPageChange(pageNum)}
                aria-current={isActive ? 'page' : undefined}
                aria-label={`Page ${pageNum}`}
              >
                {pageNum}
              </button>
            );
          })}

        {/* Next page */}
        <button
          type="button"
          className="app-pagination-btn nav-step"
          disabled={safeCurrentPage >= totalPages || disabled}
          onClick={() => onPageChange(Math.min(totalPages, safeCurrentPage + 1))}
          title="Next page"
          aria-label="Next page"
        >
          Next ›
        </button>

        {/* Jump to last page */}
        {totalPages > 3 && (
          <button
            type="button"
            className="app-pagination-btn nav-step"
            disabled={safeCurrentPage >= totalPages || disabled}
            onClick={() => onPageChange(totalPages)}
            title="Last page"
            aria-label="Last page"
          >
            Last »
          </button>
        )}
      </div>
    </div>
  );
};
