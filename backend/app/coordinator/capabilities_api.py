"""Capabilities overview API for user onboarding, Console Home, and Capabilities Hub."""
from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.service import Principal, get_current_user, get_db
from app.coordinator.capabilities_service import (
    build_capabilities_overview,
    complete_user_guide_step,
    dismiss_user_quick_guide,
)
from app.infra.settings_store import load_agents_config

router = APIRouter(prefix="/api/v2/capabilities", tags=["capabilities"])


class CompleteGuideStepRequest(BaseModel):
    step: Literal["try_chat", "visit_capabilities", "open_workspace"]


@router.get("/overview")
async def get_capabilities_overview(
    request: Request,
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    agents_config = await load_agents_config(db, request.app.state.settings)
    return await build_capabilities_overview(db, principal, agents_config=agents_config)


@router.post("/onboarding/complete-step")
async def complete_onboarding_step(
    body: CompleteGuideStepRequest,
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    return await complete_user_guide_step(db, principal, body.step)


@router.post("/onboarding/dismiss-guide")
async def dismiss_onboarding_guide(
    principal: Principal = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> dict[str, Any]:
    return await dismiss_user_quick_guide(db, principal)
