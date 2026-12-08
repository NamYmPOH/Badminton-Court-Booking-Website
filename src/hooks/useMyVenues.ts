"use client";

import { useEffect, useState } from "react";
import { useAuth } from "@/context/AuthContext";

export interface MyVenue {
  id: string;
  name: string;
  slug: string;
  address: string | null;
  status: string;
  isOwner: boolean;
}

const OPERATOR_ROLES = ["ADMIN", "OWNER", "STAFF"];

/** Cơ sở user làm chủ hoặc là nhân viên; `null` khi đang tải. Khách hàng thường không gọi API. */
export function useMyVenues(): MyVenue[] | null {
  const { user } = useAuth();
  const [venues, setVenues] = useState<MyVenue[] | null>(null);
  const userId = user?.id;
  const isOperator = Boolean(user && OPERATOR_ROLES.includes(user.role));

  useEffect(() => {
    if (!userId || !isOperator) {
      setVenues([]);
      return;
    }
    let active = true;
    fetch("/api/venue-operations/my-venues", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : { venues: [] }))
      .then((data) => active && setVenues(data.venues || []))
      .catch(() => active && setVenues([]));
    return () => {
      active = false;
    };
  }, [userId, isOperator]);

  return venues;
}
