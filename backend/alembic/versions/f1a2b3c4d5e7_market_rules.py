"""market permissions (closure addendum R5)

Revision ID: f1a2b3c4d5e7
Revises: e0f1a2b3c4d5
Create Date: 2026-12-29 12:00:00
"""
from __future__ import annotations

from alembic import op
import sqlalchemy as sa


revision = 'f1a2b3c4d5e7'
down_revision = 'e0f1a2b3c4d5'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'market_rules',
        sa.Column('buyer_country', sa.String(length=2), nullable=False),
        sa.Column('professional_country', sa.String(length=2), nullable=False),
        sa.Column('profession', sa.String(length=100), nullable=False),
        sa.Column('currency', sa.String(length=3), nullable=False),
        sa.Column('open', sa.Boolean(), nullable=False),
        sa.Column('authority', sa.String(length=500), nullable=False),
        sa.Column('review_on', sa.Date(), nullable=True),
        sa.Column('notice', sa.String(length=500), nullable=True),
        sa.Column('changed_by', sa.UUID(), nullable=True),
        sa.Column('id', sa.UUID(), nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('id', name=op.f('pk_market_rules')),
        sa.UniqueConstraint('buyer_country', 'professional_country', 'profession', 'currency', name='uq_market_rules_combination'),
        schema='admin',
    )


def downgrade() -> None:
    op.drop_table('market_rules', schema='admin')
