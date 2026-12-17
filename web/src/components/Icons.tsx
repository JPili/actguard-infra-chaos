import React from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  CornerDownRight,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";

interface IconProps {
  size?: number;
  className?: string;
}

export function ShieldCheckIcon({ size = 16, className }: IconProps) {
  return (
    <ShieldCheck
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      className={className}
    />
  );
}

export function ShieldAlertIcon({ size = 13, className }: IconProps) {
  return (
    <ShieldAlert
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      className={className}
    />
  );
}

export function PlayIcon({ size = 14, className }: IconProps) {
  return (
    <Play
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      className={className}
    />
  );
}

export function ReplayIcon({ size = 14, className }: IconProps) {
  return (
    <RotateCcw
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      className={className}
    />
  );
}

export function ClockIcon({ size = 15, className }: IconProps) {
  return (
    <Clock
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      className={className}
    />
  );
}

export function CheckCircleIcon({ size = 15, className }: IconProps) {
  return (
    <CheckCircle2
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      className={className}
    />
  );
}

export function AlertIcon({ size = 15, className }: IconProps) {
  return (
    <AlertTriangle
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      className={className}
    />
  );
}

export function CopyIcon({ size = 14, className }: IconProps) {
  return (
    <Copy
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      className={className}
    />
  );
}

export function ChevronDownIcon({ size = 14, className }: IconProps) {
  return (
    <ChevronDown
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      className={className}
    />
  );
}

export function BranchIcon({ size = 12, className }: IconProps) {
  return (
    <CornerDownRight
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      className={className}
    />
  );
}

export function ExternalLinkIcon({ size = 13, className }: IconProps) {
  return (
    <ArrowUpRight
      size={size}
      strokeWidth={1.75}
      aria-hidden="true"
      className={className}
    />
  );
}
