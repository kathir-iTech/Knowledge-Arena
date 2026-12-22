'use client';

import React from 'react';
import * as CheckboxPrimitive from '@radix-ui/react-checkbox';
import { Check, Minus } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

interface BulkAction {
  label: string;
  icon?: React.ElementType;
  variant?: 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost';
  onClick: (selectedIds: string[]) => void;
  disabled?: boolean;
}

interface BulkSelectionProps {
  selectedIds: string[];
  onSelectionChange: (ids: string[]) => void;
  allIds: string[];
  actions: BulkAction[];
  className?: string;
}

function TouchCheckbox({
  checked,
  onCheckedChange,
  ariaLabel,
  className,
}: {
  checked: boolean | 'indeterminate';
  onCheckedChange: () => void;
  ariaLabel: string;
  className?: string;
}) {
  return (
    <CheckboxPrimitive.Root
      checked={checked}
      onCheckedChange={onCheckedChange}
      aria-label={ariaLabel}
      className={cn(
        'group peer inline-flex h-9 w-9 -m-1.5 touch-target shrink-0 items-center justify-center rounded-md ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50',
        className
      )}
    >
      <span className="flex h-4 w-4 items-center justify-center rounded-sm border border-primary transition-colors group-data-[state=checked]:bg-primary group-data-[state=checked]:text-primary-foreground group-data-[state=indeterminate]:bg-primary group-data-[state=indeterminate]:text-primary-foreground">
        <CheckboxPrimitive.Indicator className="flex items-center justify-center text-current">
          {checked === 'indeterminate' ? <Minus className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" />}
        </CheckboxPrimitive.Indicator>
      </span>
    </CheckboxPrimitive.Root>
  );
}

export function BulkSelection({ selectedIds, onSelectionChange, allIds, actions, className }: BulkSelectionProps) {
  const allSelected = allIds.length > 0 && selectedIds.length === allIds.length;
  const someSelected = selectedIds.length > 0 && !allSelected;

  const toggleAll = () => {
    if (allSelected) {
      onSelectionChange([]);
    } else {
      onSelectionChange([...allIds]);
    }
  };

  return (
    <div className={cn('flex items-center gap-3 flex-wrap', className)}>
      <TouchCheckbox
        checked={allSelected ? true : someSelected ? 'indeterminate' : false}
        onCheckedChange={toggleAll}
        ariaLabel={allSelected ? 'Deselect all' : 'Select all'}
      />
      <span className="text-sm text-muted-foreground">
        {selectedIds.length} of {allIds.length} selected
      </span>
      {selectedIds.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {actions.map((action, i) => {
            const Icon = action.icon;
            return (
              <Button
                key={i}
                variant={action.variant || 'outline'}
                size="sm"
                onClick={() => action.onClick(selectedIds)}
                disabled={action.disabled}
              >
                {Icon && <Icon className="w-4 h-4 mr-1.5" />}
                {action.label}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function BulkSelectionCheckbox({
  id,
  selectedIds,
  onSelectionChange,
}: {
  id: string;
  selectedIds: string[];
  onSelectionChange: (ids: string[]) => void;
}) {
  const checked = selectedIds.includes(id);
  const toggle = () => {
    if (checked) {
      onSelectionChange(selectedIds.filter(s => s !== id));
    } else {
      onSelectionChange([...selectedIds, id]);
    }
  };

  return (
    <TouchCheckbox
      checked={checked}
      onCheckedChange={toggle}
      ariaLabel={`Select item ${id}`}
    />
  );
}
