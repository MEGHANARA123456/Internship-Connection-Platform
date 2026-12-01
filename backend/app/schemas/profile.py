# -----------------------------------------------------------------------------
# Pydantic models for profile-related data validation.
# -----------------------------------------------------------------------------

import re
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator


class StudentProfileUpdate(BaseModel):
    full_name: str = Field(min_length=2, max_length=255)
    university: str = Field(min_length=2, max_length=255)
    major: str = Field(min_length=2, max_length=255)
    graduation_year: int = Field(ge=2000, le=2100)
    bio: str | None = None
    skills: str | None = None
    avatar_url: str | None = None


class StudentHandlesUpdate(BaseModel):
    github_username: str | None
    leetcode_username: str | None

    @field_validator("github_username", mode="before")
    @classmethod
    def validate_github_username(cls, value: object) -> object:
        if value is None:
            return None
        if not isinstance(value, str):
            return value
        username = value.strip().removeprefix("@").strip()
        if not username:
            return None
        if len(username) > 39 or not re.fullmatch(r"[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*", username):
            raise ValueError("Enter a valid GitHub username")
        return username

    @field_validator("leetcode_username", mode="before")
    @classmethod
    def validate_leetcode_username(cls, value: object) -> object:
        if value is None:
            return None
        if not isinstance(value, str):
            return value
        username = value.strip().removeprefix("@").strip()
        if not username:
            return None
        if len(username) > 50 or not re.fullmatch(r"[A-Za-z0-9_-]+", username):
            raise ValueError("Enter a valid LeetCode username")
        return username


class CompanyProfileUpdate(BaseModel):
    company_name: str = Field(min_length=2, max_length=255)
    industry: str = Field(min_length=2, max_length=255)
    website: str | None = None
    description: str | None = None
    avatar_url: str | None = None
    company_size: str | None = Field(default=None, max_length=40)
    location: str | None = Field(default=None, max_length=255)
    recruiter_contact_name: str | None = Field(default=None, max_length=255)
    recruiter_contact_phone: str | None = Field(default=None, max_length=40)
    recruiter_contact_email: str | None = Field(default=None, max_length=255)

class ProfileResponse(BaseModel):
    id: int
    user_id: int
    full_name: str | None = None
    university: str | None = None
    major: str | None = None
    graduation_year: int | None = None
    bio: str | None = None
    skills: str | None = None
    github_username: str | None = None
    leetcode_username: str | None = None
    company_name: str | None = None
    industry: str | None = None
    website: str | None = None
    description: str | None = None
    verification_status: str | None = None
    verification_note: str | None = None
    avatar_url: str | None = None
    company_size: str | None = None
    location: str | None = None
    recruiter_contact_name: str | None = None
    recruiter_contact_phone: str | None = None
    recruiter_contact_email: str | None = None

class ResumeResponse(BaseModel):
    id: int
    original_filename: str
    content_type: str
    file_size: int
    uploaded_at: datetime | None = None


class ResumeEducation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    institution: str | None = Field(default=None, max_length=255)
    degree: str | None = Field(default=None, max_length=255)
    field: str | None = Field(default=None, max_length=255)
    start_date: str | None = Field(default=None, max_length=40)
    end_date: str | None = Field(default=None, max_length=40)
    graduation_year: int | None = None


class ResumeExperience(BaseModel):
    model_config = ConfigDict(extra="forbid")

    company: str | None = Field(default=None, max_length=255)
    title: str | None = Field(default=None, max_length=255)
    start_date: str | None = Field(default=None, max_length=40)
    end_date: str | None = Field(default=None, max_length=40)
    description: str | None = Field(default=None, max_length=5000)


class ResumeProject(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, max_length=255)
    description: str | None = Field(default=None, max_length=5000)
    technologies: list[str] = Field(default_factory=list, max_length=50)
    url: str | None = Field(default=None, max_length=500)

    @field_validator("technologies", mode="before")
    @classmethod
    def normalize_technologies(cls, value: object) -> object:
        if value is None:
            return []
        if isinstance(value, str):
            return [item.strip() for item in re.split(r"[,;\n]", value) if item.strip()]
        return value


class ResumeCertification(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, max_length=255)
    issuer: str | None = Field(default=None, max_length=255)
    date: str | None = Field(default=None, max_length=40)


class ResumeLinks(BaseModel):
    model_config = ConfigDict(extra="forbid")

    github: str | None = Field(default=None, max_length=500)
    linkedin: str | None = Field(default=None, max_length=500)
    portfolio: str | None = Field(default=None, max_length=500)


class ParsedResumeData(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, max_length=255)
    email: str | None = Field(default=None, max_length=255)
    phone: str | None = Field(default=None, max_length=40)
    headline: str | None = Field(default=None, max_length=255)
    summary: str | None = Field(default=None, max_length=10000)
    skills: list[str] = Field(default_factory=list, max_length=100)
    education: list[ResumeEducation] = Field(default_factory=list, max_length=20)
    experience: list[ResumeExperience] = Field(default_factory=list, max_length=30)
    projects: list[ResumeProject] = Field(default_factory=list, max_length=30)
    certifications: list[ResumeCertification] = Field(default_factory=list, max_length=30)
    links: ResumeLinks = Field(default_factory=ResumeLinks)

    @field_validator(
        "skills",
        "education",
        "experience",
        "projects",
        "certifications",
        mode="before",
    )
    @classmethod
    def deduplicate_skills(cls, value: object) -> object:
        if value is None:
            return []
        if not isinstance(value, list):
            return value
        if value and not all(isinstance(item, str) for item in value):
            return value
        seen: set[str] = set()
        skills = []
        for item in value:
            if isinstance(item, str):
                skill = item.strip()
                if len(skill) > 100:
                    raise ValueError("Skill names must be at most 100 characters")
                if skill and skill.casefold() not in seen:
                    seen.add(skill.casefold())
                    skills.append(skill)
        return skills

    @field_validator("links", mode="before")
    @classmethod
    def default_missing_links(cls, value: object) -> object:
        return {} if value is None else value


class ResumeParsePreviewResponse(BaseModel):
    resume_id: int
    filename: str
    parsed: ParsedResumeData


class ResumeParseConfirmRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    parsed: ParsedResumeData
    field_actions: dict[str, Literal["replace", "keep", "merge"]]


class ResumeParsedDataResponse(BaseModel):
    parsed: ParsedResumeData | None
    is_preview: bool