"use client";

import React, { useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { LogOut, BrainCircuit, LayoutDashboard, BarChart3, Shield, Users, BookOpen, Inbox, Settings, MessageSquare, ClipboardList, Search, Bell, User, Archive, Bot, Swords, Radar, ChevronDown } from 'lucide-react';
import {
  Sidebar,
  SidebarHeader,
  SidebarContent,
  SidebarFooter,
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuButton,
  SidebarSeparator,
} from '@/components/ui/sidebar';
import { useAuth } from '@/hooks/useAuth';
import { Avatar, AvatarImage, AvatarFallback } from '@/components/ui/avatar';
import { AvatarEditor } from './AvatarEditor';
import { NotificationBell } from '@/components/NotificationBell';
import { ThemeToggle } from '@/components/ThemeProvider';
import { useRealtimeNotifications } from '@/hooks/useRealtimeNotifications';
import { cn } from '@/lib/utils';

type NavItem = { href: string; label: string; icon: React.ComponentType<{ className?: string }> };
type NavGroup = { id: string; label: string; items: NavItem[] };

const NAV_GROUPS: NavGroup[] = [
  {
    id: 'hub',
    label: 'Command Hub',
    items: [
      { href: '/executive/workspace', label: 'Workspace', icon: LayoutDashboard },
      { href: '/executive/command-center', label: 'Command Center', icon: Radar },
      { href: '/executive/analytics', label: 'Analytics', icon: BarChart3 },
      { href: '/executive/search', label: 'Search', icon: Search },
    ],
  },
  {
    id: 'people',
    label: 'People & Content',
    items: [
      { href: '/executive/commanders', label: 'Commanders', icon: Shield },
      { href: '/executive/students', label: 'Students', icon: Users },
      { href: '/executive/question-bank', label: 'Question Bank', icon: BookOpen },
      { href: '/executive/battles', label: 'Battles', icon: Swords },
    ],
  },
  {
    id: 'ops',
    label: 'Operations',
    items: [
      { href: '/executive/requests', label: 'Requests', icon: Inbox },
      { href: '/executive/messages', label: 'Messages', icon: MessageSquare },
      { href: '/executive/notifications', label: 'Notifications', icon: Bell },
    ],
  },
  {
    id: 'system',
    label: 'System & Logs',
    items: [
      { href: '/executive/ai-logs', label: 'AI Logs', icon: Bot },
      { href: '/executive/security', label: 'Security Logs', icon: Shield },
      { href: '/executive/audit-logs', label: 'Audit Logs', icon: ClipboardList },
      { href: '/executive/settings', label: 'Settings', icon: Settings },
      { href: '/executive/backup', label: 'Backup', icon: Archive },
    ],
  },
];

const ExecutiveSidebar = () => {
  const { user, logout } = useAuth();
  const pathname = usePathname();
  const [isAvatarEditorOpen, setAvatarEditorOpen] = useState(false);
  const { notifCount, unreadMessageCount: unreadCount } = useRealtimeNotifications();
  const isInSystem = NAV_GROUPS[3].items.some((i) => pathname === i.href || pathname.startsWith(i.href + '/'));
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({
    system: !isInSystem,
  });

  if (!user) return null;

  const secondaryNav = [
    { href: '/executive/profile', label: 'Profile', icon: User },
  ];

  const isActive = (href: string) => pathname === href || pathname.startsWith(href + '/');
  const toggleGroup = (id: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <>
      <Sidebar>
        <SidebarHeader className="pb-2">
          <div className="flex items-center justify-between gap-2 px-3 py-2">
            <div className="flex items-center gap-3 min-w-0">
              <div className="flex items-center justify-center w-8 h-8 rounded-[10px] bg-primary/10 shrink-0">
                <BrainCircuit className="w-5 h-5 text-primary" aria-hidden="true" />
              </div>
              <span className="text-sm font-headline font-semibold text-foreground whitespace-nowrap hidden group-data-[state=expanded]:block tracking-tight">Quorena</span>
            </div>
            <div className="hidden group-data-[state=expanded]:flex items-center gap-0.5 shrink-0">
              <ThemeToggle compact className="h-8 w-8" />
              <NotificationBell className="[&_button]:h-8 [&_button]:w-8" />
            </div>
          </div>
        </SidebarHeader>
        <SidebarContent className="gap-1">
          {user && (
            <div className="mx-2 mb-1 pt-1">
              <button onClick={() => setAvatarEditorOpen(true)} className="flex items-center gap-3 w-full text-left rounded-[10px] p-2.5 transition-colors hover:bg-sidebar-accent group" aria-label="Change avatar">
                <Avatar className="h-9 w-9 shrink-0 ring-2 ring-sidebar-border ring-offset-1 ring-offset-sidebar">
                  {user.avatar?.startsWith('http') ? <AvatarImage src={user.avatar} alt={user.name || ''} /> : null}
                  <AvatarFallback className="bg-sidebar-accent text-sm font-medium">
                    {user.avatar?.startsWith('http')
                      ? ((user.name || '').split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2) || '?')
                      : (user.avatar || '🎮')}
                  </AvatarFallback>
                </Avatar>
                <div className="flex flex-col overflow-hidden hidden group-data-[state=expanded]:flex min-w-0">
                  <span className="font-medium text-sm truncate leading-tight text-sidebar-accent-foreground">{user.name || 'User'}</span>
                  <span className="text-[11px] text-sidebar-foreground capitalize leading-tight">Executive</span>
                </div>
              </button>
            </div>
          )}
          <SidebarSeparator className="mb-1" />
          <div className="space-y-1.5">
            {NAV_GROUPS.map((group) => {
              const hasActiveChild = group.items.some((item) => isActive(item.href));
              const isCollapsed = collapsedGroups[group.id] === true && !hasActiveChild;
              return (
                <div key={group.id} className="space-y-0.5">
                  <button
                    type="button"
                    onClick={() => toggleGroup(group.id)}
                    aria-expanded={!isCollapsed}
                    className="hidden group-data-[state=expanded]:flex w-full items-center justify-between px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-sidebar-foreground/65 hover:text-sidebar-foreground transition-colors"
                  >
                    <span>{group.label}</span>
                    <ChevronDown className={cn('h-3.5 w-3.5 transition-transform duration-200', isCollapsed && '-rotate-90')} />
                  </button>
                  <SidebarMenu className={cn(isCollapsed && 'group-data-[state=expanded]:hidden')}>
                    {group.items.map((item) => {
                      const active = isActive(item.href);
                      const hasBadge = (item.href === '/executive/messages' && unreadCount > 0) || (item.href === '/executive/notifications' && notifCount > 0);
                      const badgeCount = item.href === '/executive/messages' ? unreadCount : item.href === '/executive/notifications' ? notifCount : 0;
                      return (
                        <SidebarMenuItem key={item.href}>
                          <SidebarMenuButton
                            asChild
                            isActive={active}
                            tooltip={item.label}
                            className={cn(
                              active && "bg-primary/10 text-primary font-medium hover:bg-primary/10 hover:text-primary",
                              !active && hasBadge && "relative"
                            )}
                          >
                            <Link href={item.href}>
                              <item.icon className={cn("!size-[18px]", active && "text-primary")} />
                              <span>{item.label}</span>
                              {hasBadge && badgeCount > 0 && (
                                <span className="ml-auto flex h-5 w-5 items-center justify-center rounded-full bg-destructive text-[10px] font-medium text-destructive-foreground">
                                  {badgeCount > 9 ? '9+' : badgeCount}
                                </span>
                              )}
                            </Link>
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                      );
                    })}
                  </SidebarMenu>
                </div>
              );
            })}
          </div>
          <SidebarSeparator className="my-1" />
          <SidebarMenu>
            {secondaryNav.map((item) => {
              const active = isActive(item.href);
              return (
                <SidebarMenuItem key={item.href}>
                  <SidebarMenuButton
                    asChild
                    isActive={active}
                    tooltip={item.label}
                    className={cn(active && "bg-primary/10 text-primary font-medium hover:bg-primary/10 hover:text-primary")}
                  >
                    <Link href={item.href}>
                      <item.icon className={cn("!size-[18px]", active && "text-primary")} />
                      <span>{item.label}</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              );
            })}
          </SidebarMenu>
        </SidebarContent>
        <SidebarFooter className="border-t border-sidebar-border/50 pt-3">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton onClick={logout} tooltip="Log Out" className="text-sidebar-foreground hover:text-destructive hover:bg-destructive/5">
                <LogOut className="!size-[18px]" />
                <span>Log Out</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
      </Sidebar>
      {user && (
          <AvatarEditor
            isOpen={isAvatarEditorOpen}
            setIsOpen={setAvatarEditorOpen}
            currentAvatar={user.avatar}
          />
      )}
    </>
  );
};

export default ExecutiveSidebar;
