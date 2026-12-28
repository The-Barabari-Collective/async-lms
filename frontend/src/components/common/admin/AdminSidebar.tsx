import { useState } from 'react';
import {
  LayoutDashboard,
  School,
  BookOpen,
  GitBranch,
  Lock,
  Users,
  ClipboardCheck,
  CheckCircle2,
  BarChart3,
  Settings,
  Sparkles,
  Inbox,
  X,
  CalendarCheck,
  ChevronDown,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { NavLink, useLocation } from 'react-router';
import Logo from '../Logo';
import { useAppSelector } from '@/app/hooks';
import { selectUser } from '@/features/auth/authSelectors';

const menuItems = [
  { name: 'Dashboard', icon: LayoutDashboard, path: '/dashboard/admin' },
  { name: 'Colleges', icon: School, path: '/dashboard/admin/colleges' },
  { name: 'Courses', icon: BookOpen, path: '/dashboard/admin/courses' },
  {
    name: 'Learning Flow',
    icon: GitBranch,
    path: '/dashboard/admin/learning-flow',
  },
  { name: 'Lock Control', icon: Lock, path: '/dashboard/admin/lock-control' },
  { name: 'Users', icon: Users, path: '/dashboard/admin/users' },
  { name: 'Course Requests', icon: Inbox, path: '/dashboard/admin/requests' },
  // Hidden from sidebar for now (route/page kept intact):
  // {
  //   name: 'Assignments',
  //   icon: ClipboardCheck,
  //   path: '/dashboard/admin/assignment-management',
  // },
  {
    name: 'Batch Tasks',
    icon: ClipboardCheck,
    path: '/dashboard/admin/batch-tasks',
  },
  {
    name: 'Evaluations',
    icon: CheckCircle2,
    path: '/dashboard/admin/evaluations',
  },
  {
    name: 'AI Curriculum',
    icon: Sparkles,
    path: '/dashboard/admin/ai-curriculum',
  },
  { name: 'Analytics', icon: BarChart3, path: '/dashboard/admin/analytics' },
  { name: 'Settings', icon: Settings, path: '/dashboard/admin/settings' },
];

import SidebarToggleIcon from '@/components/common/icons/SidebarToggleIcon';

export default function AdminSidebar({
  isOpen,
  toggle,
  isMobile = false,
  onCloseMobile,
}: {
  isOpen: boolean;
  toggle?: () => void;
  isMobile?: boolean;
  onCloseMobile?: () => void;
}) {
  const currentUser = useAppSelector(selectUser);
  const location = useLocation();
  const isAttendanceActive = location.pathname.startsWith('/dashboard/admin/attendance');
  const [attendanceMenu, setAttendanceMenu] = useState({
    locationKey: location.key,
    open: isAttendanceActive,
  });
  if (attendanceMenu.locationKey !== location.key) {
    setAttendanceMenu({ locationKey: location.key, open: isAttendanceActive });
  }
  const isAttendanceOpen = attendanceMenu.locationKey === location.key
    ? attendanceMenu.open
    : isAttendanceActive;

  const handleLinkClick = () => {
    if (isMobile && onCloseMobile) {
      onCloseMobile();
    }
  };

  const handleAttendanceClick = () => {
    if (!isOpen && !isMobile && toggle) {
      toggle();
      setAttendanceMenu({ locationKey: location.key, open: true });
    } else {
      setAttendanceMenu({ locationKey: location.key, open: !isAttendanceOpen });
    }
  };

  const handleDashboardSubClick = () => {
    handleLinkClick();
    if (isOpen && !isMobile && toggle) {
      toggle();
    }
  };

  const initials =
    currentUser?.full_name
      ?.split(' ')
      .map((n) => n[0])
      .join('')
      .toUpperCase()
      .slice(0, 2) || 'A';

  return (
    <aside
      className={cn(
        'h-full flex flex-col transition-all duration-300 bg-[#191C34] text-slate-300 overflow-hidden',
        isMobile ? 'w-full' : isOpen ? 'w-64' : 'w-20',
      )}
    >
      {/* Brand Header */}
      <div
        className={cn(
          'h-16 flex items-center shrink-0 mt-2 sm:mt-4 transition-all',
          isOpen || isMobile
            ? 'justify-between px-5 sm:px-6'
            : 'flex-col justify-center gap-1 px-1 py-1'
        )}
      >
        <div className='flex items-center gap-3 min-w-0'>
          <Logo className={isOpen || isMobile ? 'h-10 w-10 sm:h-12 sm:w-12 shrink-0' : 'h-8 w-8 shrink-0'} iconOnly={!isOpen && !isMobile} />
          {(isOpen || isMobile) && (
            <span className='font-bold text-lg sm:text-xl text-white tracking-tight truncate'>
              CodeGuru
            </span>
          )}
        </div>

        {/* Toggle inside sidebar for desktop */}
        {!isMobile && toggle && (
          <button
            type='button'
            onClick={toggle}
            className='p-1.5 rounded-lg text-white/70 hover:text-white hover:bg-white/10 transition-colors cursor-pointer shrink-0'
            aria-label={isOpen ? 'Collapse sidebar' : 'Expand sidebar'}
            title={isOpen ? 'Collapse sidebar' : 'Expand sidebar'}
          >
            <SidebarToggleIcon className='w-5 h-5 text-white' />
          </button>
        )}

        {isMobile && onCloseMobile && (
          <button
            onClick={onCloseMobile}
            className='p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center'
            aria-label='Close sidebar'
          >
            <X size={20} />
          </button>
        )}
      </div>

      {/* Nav Items */}
      <nav
        className={cn(
          'min-h-0 flex-1 py-4 px-3 space-y-1 overflow-x-hidden overflow-y-auto [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden',
        )}
      >
        {menuItems.slice(0, 6).map((item) => (
          <NavLink
            key={item.name}
            to={item.path}
            end={item.path === '/dashboard/admin'}
            onClick={() => {
              if (isMobile && onCloseMobile) {
                onCloseMobile();
              }
            }}
            className={({ isActive }) =>
              cn(
                'flex w-full items-center gap-3 px-3 py-2.5 sm:py-3 rounded-xl transition-all group min-h-[44px]',
                !isOpen && !isMobile && 'justify-center px-0',
                isActive
                  ? 'bg-[#333d7c] text-white shadow-sm'
                  : 'hover:bg-[#2a3469] hover:text-white',
              )
            }
          >
            {({ isActive }) => (
              <>
                <item.icon
                  size={20}
                  className={cn(
                    'shrink-0',
                    isActive
                      ? 'text-white'
                      : 'text-slate-400 group-hover:text-slate-300',
                  )}
                />
                {(isOpen || isMobile) && (
                  <span className='font-medium text-[13px] sm:text-[14px] truncate'>{item.name}</span>
                )}
                {isActive && (isOpen || isMobile) && (
                  <div className='ml-auto w-1.5 h-1.5 rounded-full bg-yellow-400 shrink-0' />
                )}
              </>
            )}
          </NavLink>
        ))}

        {/* Attendance Dropdown */}
        <div className='space-y-1'>
          <button
            type='button'
            onClick={handleAttendanceClick}
            aria-label='Attendance'
            aria-expanded={isAttendanceOpen && (isOpen || isMobile)}
            className={cn(
              'flex w-full items-center gap-3 px-3 py-2.5 sm:py-3 rounded-xl transition-all group min-h-[44px]',
              !isOpen && !isMobile && 'justify-center px-0',
              isAttendanceActive
                ? 'bg-[#333d7c] text-white shadow-sm'
                : 'hover:bg-[#2a3469] hover:text-white',
            )}
          >
            <CalendarCheck
              size={20}
              className={cn(
                'shrink-0',
                isAttendanceActive
                  ? 'text-white'
                  : 'text-slate-400 group-hover:text-slate-300',
              )}
            />
            {(isOpen || isMobile) && (
              <>
                <span className='font-medium text-[13px] sm:text-[14px] truncate flex-1 text-left'>
                  Attendance
                </span>
                <ChevronDown
                  size={16}
                  className={cn(
                    'transition-transform duration-200 text-slate-400',
                    isAttendanceOpen && 'rotate-180 text-white',
                  )}
                />
              </>
            )}
          </button>

          {/* Attendance Submenu */}
          {isAttendanceOpen && (isOpen || isMobile) && (
            <div className='pl-9 pr-1 space-y-1 animate-in fade-in duration-150'>
              <NavLink
                to='/dashboard/admin/attendance'
                onClick={handleDashboardSubClick}
                className={({ isActive }) =>
                  cn(
                    'flex items-center px-3 py-2 rounded-lg text-xs font-medium transition-colors',
                    isActive
                      ? 'bg-[#2a3469] text-yellow-400 font-semibold'
                      : 'text-slate-400 hover:text-slate-200 hover:bg-[#2a3469]/50',
                  )
                }
              >
                Dashboard
              </NavLink>
            </div>
          )}
        </div>

        {menuItems.slice(6).map((item) => (
          <NavLink
            key={item.name}
            to={item.path}
            end={item.path === '/dashboard/admin'}
            onClick={() => {
              if (isMobile && onCloseMobile) {
                onCloseMobile();
              }
            }}
            className={({ isActive }) =>
              cn(
                'flex w-full items-center gap-3 px-3 py-2.5 sm:py-3 rounded-xl transition-all group min-h-[44px]',
                !isOpen && !isMobile && 'justify-center px-0',
                isActive
                  ? 'bg-[#333d7c] text-white shadow-sm'
                  : 'hover:bg-[#2a3469] hover:text-white',
              )
            }
          >
            {({ isActive }) => (
              <>
                <item.icon
                  size={20}
                  className={cn(
                    'shrink-0',
                    isActive
                      ? 'text-white'
                      : 'text-slate-400 group-hover:text-slate-300',
                  )}
                />
                {(isOpen || isMobile) && (
                  <span className='font-medium text-[13px] sm:text-[14px] truncate'>{item.name}</span>
                )}
                {isActive && (isOpen || isMobile) && (
                  <div className='ml-auto w-1.5 h-1.5 rounded-full bg-yellow-400 shrink-0' />
                )}
              </>
            )}
          </NavLink>
        ))}
      </nav>

      {/* User Profile Section - Bottom */}
      <div className='p-3.5 sm:p-4 border-t border-[#222644] bg-[#191C34] shrink-0'>
        <div
          className={cn('flex items-center gap-3', !isOpen && !isMobile && 'justify-center')}
        >
          <div className='w-9 h-9 sm:w-10 sm:h-10 rounded-full bg-[#3b82f6] flex items-center justify-center text-white font-bold shrink-0 text-xs sm:text-sm'>
            {initials}
          </div>
          {(isOpen || isMobile) && (
            <div className='min-w-0 flex-1'>
              <p className='text-xs sm:text-sm font-bold text-white truncate'>
                {currentUser?.full_name || 'Admin'}
              </p>
              <p className='text-[11px] text-yellow-400 font-medium truncate leading-tight capitalize'>
                {currentUser?.role?.replace(/_/g, ' ') || 'Admin'}
              </p>
            </div>
          )}
        </div>
      </div>
    </aside>
  );
}
