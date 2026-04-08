import { useEffect } from "react";
import { To, useNavigate } from "react-router-dom";
import toast from "react-hot-toast";
import { TEXT_404_NOT_FOUND } from "@/text";

export default function NotFound(props: { noToast?: boolean }) {
  const navigate = useNavigate();
  useEffect(() => {
    if (!props.noToast) {
      toast.error(TEXT_404_NOT_FOUND);
    }
    navigate(-1 as To, {
      viewTransition: true,
    });
  }, []);
  return <></>;
}
